import axios, { AxiosInstance, AxiosRequestConfig } from 'axios';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { QuickBaseConfig, QuickBaseField, QuickBaseTable, QuickBaseRecord, QueryOptions, PipelinesPage } from '../types/quickbase.js';
import type { RelayTransport } from '../relay/types.js';
import { envFlag } from '../utils/env.js';
import { formatErrorForLog } from '../utils/errors.js';
import { withSecretRedaction } from '../utils/secretRedaction.js';

/** A 502 or 503 can arrive after QuickBase has done the work, so a write answered with one may have succeeded. */
const isUnconfirmedStatus = (status: number | undefined): boolean => status === 502 || status === 503;

/** Added to the error of such a write, so the caller does not simply run it again. */
const MAY_HAVE_RUN_NOTE =
  ' (QuickBase may already have done the work, so check whether the change was made before trying again)';

export class QuickBaseClient {
  private axios: AxiosInstance;
  private config: QuickBaseConfig;
  private logApi: boolean;
  private relayClient: RelayTransport | null = null;

  private static extractCreatedRecordIds(responseData: any): number[] {
    const normalizeIds = (ids: unknown[]): number[] =>
      ids
        .map((id) => (typeof id === 'number' ? id : Number(id)))
        .filter((n) => Number.isFinite(n));

    // Common shapes from QuickBase API for create/upsert
    const metadataIds =
      responseData?.metadata?.createdRecordIds ??
      responseData?.metadata?.recordIds ??
      responseData?.createdRecordIds;

    if (Array.isArray(metadataIds)) {
      const ids = normalizeIds(metadataIds);
      if (ids.length > 0) return ids;
    }

    // Fallback to record field 3 (Record ID) from returned data
    const rows = responseData?.data;
    if (Array.isArray(rows)) {
      const ids = rows
        .map((row: any) => {
          const recordIdCell = row?.['3'] ?? row?.[3];
          const value = recordIdCell?.value;
          return typeof value === 'number' ? value : Number(value);
        })
        .filter((n: any) => Number.isFinite(n));

      if (ids.length > 0) return ids;
    }

    return [];
  }

  constructor(config: QuickBaseConfig) {
    this.config = config;
    this.logApi = envFlag('QB_LOG_API', false);
    this.axios = axios.create({
      baseURL: `https://api.quickbase.com/v1`,
      timeout: config.timeout,
      headers: {
        'QB-Realm-Hostname': config.realm,
        'User-Agent': 'QuickBase-MCP-Server/1.0.0',
        'Authorization': `QB-USER-TOKEN ${config.userToken}`
      }
    });
    // Set Content-Type only for requests that carry a body — GET/HEAD/DELETE
    // requests must NOT send Content-Type or QuickBase returns HTTP 415.
    this.axios.defaults.headers.post['Content-Type'] = 'application/json';
    this.axios.defaults.headers.put['Content-Type'] = 'application/json';
    this.axios.defaults.headers.patch['Content-Type'] = 'application/json';

    // Add request/response interceptors for logging and error handling
    this.axios.interceptors.request.use(
      (config) => {
        if (this.logApi) {
          console.log(`QB API Request: ${config.method?.toUpperCase()} ${config.url}`);
        }
        return config;
      },
      (error) => Promise.reject(error)
    );

    this.axios.interceptors.response.use(
      (response) => {
        if (this.logApi) {
          console.log(`QB API Response: ${response.status} ${response.config.url}`);
        }
        return response;
      },
      async (error) => {
        if (this.logApi) {
          console.error(`QB API Error: ${formatErrorForLog(error)}`);
        }

        // Retry transient errors with exponential backoff.
        type RetryConfig = AxiosRequestConfig & { _retryCount?: number };
        const config = error.config as RetryConfig | undefined;
        if (config && axios.isAxiosError(error)) {
          const status = error.response?.status;
          // QuickBase says to send a 429 again. A 502 or 503 can arrive after the
          // work was done, so only calls that change nothing are sent again then.
          // A POST counts as a write unless it is listed here.
          const readOnly = config.method === 'get'
            || (config.method === 'post' && config.url === '/records/query');
          if (isUnconfirmedStatus(status) && !readOnly) {
            error.message += MAY_HAVE_RUN_NOTE;
          } else if (status === 429 || isUnconfirmedStatus(status)) {
            config._retryCount = (config._retryCount ?? 0) + 1;
            if (config._retryCount <= this.config.maxRetries) {
              const delayMs = Math.min(1000 * Math.pow(2, config._retryCount - 1), 30_000);
              await new Promise<void>(resolve => setTimeout(resolve, delayMs));
              return this.axios(config);
            }
          }
        }

        return Promise.reject(error);
      }
    );
  }

  // ========== APPLICATION METHODS ==========

  /** Fetch metadata for the configured QuickBase application. */
  async getAppInfo(): Promise<any> {
    const response = await this.axios.get(`/apps/${this.config.appId}`);
    return response.data;
  }

  /** Return a list of all tables in the configured application. */
  async getAppTables(): Promise<any[]> {
    const response = await this.axios.get(`/tables`, {
      params: { appId: this.config.appId }
    });
    return response.data;
  }

  // ========== TABLE METHODS ==========

  /**
   * Create a new table in the application.
   * @param table - Table configuration. `singleRecordName` defaults to the table name
   *   with a trailing 's' stripped (e.g. "Contacts" → "Contact"); supply it explicitly
   *   for irregular plurals (e.g. "Companies" → "Company").
   */
  async createTable(table: { name: string; description?: string; singleRecordName?: string }): Promise<string> {
    const derivedSingular = table.name.endsWith('s') && table.name.length > 1
      ? table.name.slice(0, -1)
      : table.name;
    const response = await this.axios.post('/tables', {
      appId: this.config.appId,
      name: table.name,
      description: table.description,
      singleRecordName: table.singleRecordName ?? derivedSingular,
      pluralRecordName: table.name
    });
    return response.data.id;
  }

  async getTableInfo(tableId: string): Promise<any> {
    const response = await this.axios.get(`/tables/${tableId}`, {
      params: { appId: this.config.appId }
    });
    return response.data;
  }

  async updateTable(tableId: string, updates: Partial<QuickBaseTable>): Promise<void> {
    await this.axios.post(`/tables/${tableId}`, {
      appId: this.config.appId,
      ...updates
    });
  }

  async deleteTable(tableId: string): Promise<void> {
    await this.axios.delete(`/tables/${tableId}`, {
      params: { appId: this.config.appId }
    });
  }

  // ========== FIELD METHODS ==========

  async getTableFields(tableId: string): Promise<any[]> {
    const response = await this.axios.get(`/fields`, {
      params: { tableId }
    });
    return response.data;
  }

  async createField(tableId: string, field: QuickBaseField): Promise<number> {
    const fieldData: any = {
      label: field.label,
      fieldType: field.fieldType,
      required: field.required,
      unique: field.unique
    };

    // Add field-specific properties
    if (field.choices && ['text_choice', 'multiselect'].includes(field.fieldType)) {
      fieldData.properties = {
        choices: field.choices
      };
    }

    if (field.formula && field.fieldType === 'formula') {
      fieldData.formula = field.formula;
    }

    const response = await this.axios.post('/fields', fieldData, { params: { tableId } });
    return response.data.id;
  }

  async updateField(tableId: string, fieldId: number, updates: Partial<QuickBaseField>): Promise<void> {
    await this.axios.post(`/fields/${fieldId}`, updates, { params: { tableId } });
  }

  async deleteField(tableId: string, fieldId: number): Promise<void> {
    await this.axios.delete(`/fields/${fieldId}`, {
      params: { tableId }
    });
  }

  // ========== RECORD METHODS ==========

  async getRecords(tableId: string, options?: QueryOptions): Promise<any[]> {
    const params: any = { from: tableId };
    
    if (options?.select) {
      params.select = options.select;
    }
    if (options?.where) {
      params.where = options.where;
    }
    if (options?.sortBy) {
      params.sortBy = options.sortBy;
    }
    if (options?.groupBy) {
      params.groupBy = options.groupBy;
    }
    if (options?.top) {
      params.top = options.top;
    }
    if (options?.skip) {
      params.skip = options.skip;
    }

    const response = await this.axios.post('/records/query', params);
    return response.data.data;
  }

  async getRecord(tableId: string, recordId: number, fieldIds?: number[]): Promise<any> {
    const params: any = { from: tableId };
    if (fieldIds) {
      params.select = fieldIds;
    }

    const response = await this.axios.post('/records/query', {
      ...params,
      where: `{3.EX.${recordId}}`
    });
    
    return response.data.data[0] || null;
  }

  /**
   * Create a new record in a table.
   * @returns The new record ID, or `null` if the QuickBase API did not return one.
   */
  async createRecord(tableId: string, record: QuickBaseRecord): Promise<number | null> {
    const response = await this.axios.post('/records', {
      to: tableId,
      data: [{
        ...record.fields
      }]
    });
    const ids = QuickBaseClient.extractCreatedRecordIds(response.data);
    return ids.length > 0 ? ids[0] : null;
  }

  /**
   * Create multiple records in a single API call.
   * @returns Array of new record IDs (may be empty if the API does not return them).
   */
  async createRecords(tableId: string, records: QuickBaseRecord[]): Promise<number[]> {
    const response = await this.axios.post('/records', {
      to: tableId,
      data: records.map(record => record.fields)
    });
    const ids = QuickBaseClient.extractCreatedRecordIds(response.data);
    return ids;
  }

  async updateRecord(tableId: string, recordId: number, updates: Record<string, any>): Promise<void> {
    await this.axios.post('/records', {
      to: tableId,
      data: [{
        '3': { value: recordId }, // Record ID field
        ...updates
      }]
    });
  }

  async updateRecords(tableId: string, records: Array<{ recordId: number; updates: Record<string, any> }>): Promise<void> {
    await this.axios.post('/records', {
      to: tableId,
      data: records.map(({ recordId, updates }) => ({
        '3': { value: recordId },
        ...updates
      }))
    });
  }

  async deleteRecord(tableId: string, recordId: number): Promise<void> {
    await this.axios.delete('/records', {
      data: {
        from: tableId,
        where: `{3.EX.${recordId}}`
      }
    });
  }

  async deleteRecords(tableId: string, recordIds: number[]): Promise<void> {
    const whereClause = recordIds.map(id => `{3.EX.${id}}`).join('OR');
    await this.axios.delete('/records', {
      data: {
        from: tableId,
        where: whereClause
      }
    });
  }

  // ========== RELATIONSHIP METHODS ==========

  /**
   * Create a relationship. QuickBase always creates a NEW foreign key field in
   * the child table (it cannot adopt an existing field). Returns the response,
   * whose `id` is both the relationship id and the foreign key field id.
   */
  async createRelationship(
    parentTableId: string,
    childTableId: string,
    options: { foreignKeyFieldLabel?: string; lookupFieldIds?: number[] } = {}
  ): Promise<any> {
    const body: any = { parentTableId };
    if (options.foreignKeyFieldLabel !== undefined) {
      body.foreignKeyField = { label: options.foreignKeyFieldLabel };
    }
    if (options.lookupFieldIds !== undefined) {
      body.lookupFieldIds = options.lookupFieldIds;
    }

    const response = await this.axios.post(`/tables/${childTableId}/relationship`, body);
    if (response?.data?.id == null) {
      throw new Error(
        `QuickBase did not return a relationship id when relating ${childTableId} to ${parentTableId}`
      );
    }
    return response.data;
  }

  /**
   * List the relationships in which `tableId` is the CHILD table.
   *
   * The QuickBase endpoint is child-scoped: it returns the relationships that
   * hang off this table's foreign keys — the tables this one points AT. It does
   * NOT return relationships where this table is the parent, so it cannot
   * answer "which tables reference this one?".
   *
   * Note the path is plural (`/relationships`) for this list operation, while
   * create/update/delete use the singular `/relationship`. Results are paged
   * via `skip`; this walks every page so callers receive the complete set.
   */
  async getRelationships(tableId: string): Promise<any[]> {
    const relationships: any[] = [];
    const seen = new Set<unknown>();
    let skip = 0;

    for (;;) {
      const response = await this.axios.get(`/tables/${tableId}/relationships`, {
        params: { skip }
      });

      const page: any[] = response.data?.relationships;
      // An unfamiliar answer must not read as "this table has no relationships".
      if (!Array.isArray(page)) {
        throw new Error(`Unexpected response listing relationships for table ${tableId}: no "relationships" array`);
      }
      // Without paging details, only an empty or repeated page marks the end.
      const fresh = page.filter(r => !seen.has(r.id ?? JSON.stringify(r)));
      fresh.forEach(r => seen.add(r.id ?? JSON.stringify(r)));
      relationships.push(...fresh);

      const total = response.data?.metadata?.totalRelationships;
      if (fresh.length === 0 || (typeof total === 'number' && relationships.length >= total)) {
        break;
      }
      skip += page.length;
    }

    return relationships;
  }

  // ========== ENHANCED RELATIONSHIP METHODS ==========

  /** Find the lookup field in `fields` that pulls `parentFieldId` through `referenceFieldId`. */
  private static findLookup(fields: any[], referenceFieldId: number, parentFieldId: number): any | undefined {
    return fields.find(f =>
      f.mode === 'lookup' &&
      f.properties?.lookupReferenceFieldId === referenceFieldId &&
      f.properties?.lookupTargetFieldId === parentFieldId
    );
  }

  /**
   * Create a one-to-many relationship in a single call. QuickBase creates the
   * foreign key field and the lookups; the lookups are then renamed to the
   * requested labels.
   */
  async createAdvancedRelationship(
    parentTableId: string,
    childTableId: string,
    referenceFieldLabel: string,
    lookupFields?: Array<{ parentFieldId: number; childFieldLabel: string }>
  ): Promise<{ referenceFieldId: number; lookupFieldIds: number[] }> {
    const lookups = lookupFields ?? [];

    // Validate everything before the first write.
    const labels = lookups.map(l => l.childFieldLabel.trim());
    if (labels.some(label => label === '')) {
      throw new Error('Each lookup field needs a non-empty childFieldLabel');
    }
    const folded = labels.map(label => label.toLowerCase());
    const repeatedAt = folded.findIndex((label, i) => folded.indexOf(label) !== i);
    if (repeatedAt !== -1) {
      throw new Error(`Duplicate childFieldLabel "${labels[repeatedAt]}" in lookupFields (labels are compared ignoring case)`);
    }
    const clashAt = folded.indexOf(referenceFieldLabel.trim().toLowerCase());
    if (clashAt !== -1) {
      throw new Error(`childFieldLabel "${labels[clashAt]}" repeats referenceFieldLabel (labels are compared ignoring case)`);
    }
    const parentFieldIds = lookups.map(l => l.parentFieldId);
    const duplicate = parentFieldIds.find((id, i) => parentFieldIds.indexOf(id) !== i);
    if (duplicate !== undefined) {
      throw new Error(`Duplicate parentFieldId ${duplicate} in lookupFields`);
    }
    if (lookups.length > 0) {
      const parentFields = await this.getTableFields(parentTableId);
      const parentIds = new Set(parentFields.map(f => f.id));
      const missing = parentFieldIds.filter(id => !parentIds.has(id));
      if (missing.length > 0) {
        throw new Error(`Parent field(s) ${missing.join(', ')} not found in parent table ${parentTableId}`);
      }
    }

    const relationship = await this.createRelationship(parentTableId, childTableId, {
      foreignKeyFieldLabel: referenceFieldLabel,
      lookupFieldIds: lookups.length > 0 ? parentFieldIds : undefined
    });
    const referenceFieldId: number = relationship.id;
    // Every new lookup id known so far, so a failure at any step can name them all.
    const newLookupIds = new Set<number>(
      (relationship.lookupFields ?? []).map((f: any) => f.id).filter((id: unknown) => typeof id === 'number')
    );
    const lookupFieldIds: number[] = [];

    try {
      if (lookups.length > 0) {
        const childFields = await this.getTableFields(childTableId);
        const found = lookups.map(lookup =>
          QuickBaseClient.findLookup(childFields, referenceFieldId, lookup.parentFieldId)
        );
        found.forEach(f => f && newLookupIds.add(f.id));
        const missingIndex = found.findIndex(f => !f);
        if (missingIndex !== -1) {
          throw new Error(
            `no lookup field for parent field ${lookups[missingIndex].parentFieldId} appeared in child table ${childTableId}`
          );
        }
        lookupFieldIds.push(...found.map(f => f!.id));

        for (let i = 0; i < lookups.length; i++) {
          await this.updateField(childTableId, lookupFieldIds[i], { label: lookups[i].childFieldLabel });
        }
      }
    } catch (error) {
      const known = newLookupIds.size > 0 ? ` and lookup field id(s) ${[...newLookupIds].join(', ')}` : '';
      const message = `Relationship created (foreign key field id ${referenceFieldId}${known}) but a later step failed: ${formatErrorForLog(error)}`;
      console.error(`Error creating advanced relationship: ${message}`);
      throw new Error(message);
    }

    return { referenceFieldId, lookupFieldIds };
  }

  /**
   * Add a lookup to an existing relationship. QuickBase has no "create lookup
   * field" call: lookups are added through the relationship update, which gives
   * the new field a default label, so it is renamed afterwards.
   */
  async createLookupField(
    childTableId: string,
    parentTableId: string,
    referenceFieldId: number,
    parentFieldId: number,
    lookupFieldLabel: string
  ): Promise<number> {
    const before = await this.getTableFields(childTableId);
    const referenceField = before.find(f => f.id === referenceFieldId);
    if (!referenceField) {
      throw new Error(`Reference field ${referenceFieldId} not found in child table ${childTableId}`);
    }
    if (referenceField.properties?.foreignKey !== true) {
      throw new Error(`Field ${referenceFieldId} in child table ${childTableId} is not a foreign key field`);
    }
    const masterTableId = referenceField.properties?.masterTableId;
    // QuickBase records no parent on a broken relationship, so that is a mismatch too.
    if (masterTableId !== parentTableId) {
      throw new Error(
        `Foreign key field ${referenceFieldId} points at table ${masterTableId ?? 'unknown'}, not ${parentTableId}`
      );
    }

    const existing = QuickBaseClient.findLookup(before, referenceFieldId, parentFieldId);
    if (existing) {
      throw new Error(
        `A lookup of parent field ${parentFieldId} through foreign key ${referenceFieldId} already exists (field ${existing.id})`
      );
    }

    await this.axios.post(`/tables/${childTableId}/relationship/${referenceFieldId}`, {
      lookupFieldIds: [parentFieldId]
    });

    const beforeIds = new Set(before.map(f => f.id));
    let after: any[];
    try {
      after = await this.getTableFields(childTableId);
    } catch (error) {
      throw new Error(
        `The lookup of parent field ${parentFieldId} through foreign key ${referenceFieldId} WAS added to the relationship ` +
        `(it has QuickBase's default label and was not renamed to "${lookupFieldLabel}"), but re-reading the fields of child table ` +
        `${childTableId} failed: ${formatErrorForLog(error)}`
      );
    }
    const created = after.find(f =>
      !beforeIds.has(f.id) &&
      f.mode === 'lookup' &&
      f.properties?.lookupReferenceFieldId === referenceFieldId &&
      f.properties?.lookupTargetFieldId === parentFieldId
    );
    if (!created) {
      throw new Error(
        `The relationship was updated but no new lookup field for parent field ${parentFieldId} appeared in child table ${childTableId}`
      );
    }

    try {
      await this.updateField(childTableId, created.id, { label: lookupFieldLabel });
    } catch (error) {
      throw new Error(
        `Lookup field ${created.id} was created but renaming it to "${lookupFieldLabel}" failed: ${formatErrorForLog(error)}`
      );
    }
    return created.id;
  }

  async validateRelationship(
    parentTableId: string,
    childTableId: string,
    foreignKeyFieldId: number
  ): Promise<{ isValid: boolean; issues: string[]; orphanedRecords: number }> {
    const issues: string[] = [];
    let orphanedRecords = 0;

    try {
      // Check if parent table exists
      await this.getTableInfo(parentTableId);
    } catch (error) {
      issues.push(`Parent table ${parentTableId} not found`);
    }

    try {
      // Check if child table exists
      await this.getTableInfo(childTableId);
    } catch (error) {
      issues.push(`Child table ${childTableId} not found`);
    }

    try {
      // Check if foreign key field exists
      const childFields = await this.getTableFields(childTableId);
      const foreignKeyField = childFields.find(field => field.id === foreignKeyFieldId);
      let checkOrphans = true;
      if (!foreignKeyField) {
        issues.push(`Foreign key field ${foreignKeyFieldId} not found in child table`);
        checkOrphans = false;
      } else if (foreignKeyField.properties?.foreignKey !== true) {
        issues.push(`Field ${foreignKeyFieldId} is not a foreign key field`);
        checkOrphans = false;
      } else {
        const masterTableId = foreignKeyField.properties?.masterTableId;
        // QuickBase records no parent on a broken relationship, so that is a mismatch too.
        if (masterTableId !== parentTableId) {
          issues.push(`Field ${foreignKeyFieldId} points at table ${masterTableId ?? 'unknown'}, not parent table ${parentTableId}`);
          checkOrphans = false;
        }
      }

      if (checkOrphans) {
        const parentKeyFid: number = foreignKeyField.properties?.masterTableKeyFid ?? 3;
        const toKey = (cell: any): string => {
          const value = cell?.value;
          const raw = value !== null && typeof value === 'object' ? value.id : value;
          return raw == null ? '' : String(raw);
        };

        const childRecords = await this.getAllRecords(
          childTableId, [3, foreignKeyFieldId], `{${foreignKeyFieldId}.XEX.''}`
        );

        if (childRecords.length > 0) {
          const parentRecords = await this.getAllRecords(parentTableId, [parentKeyFid]);
          const parentKeys = new Set(parentRecords.map(r => toKey(r[parentKeyFid])).filter(k => k !== ''));
          for (const record of childRecords) {
            const fk = toKey(record[foreignKeyFieldId]);
            if (fk !== '' && !parentKeys.has(fk)) {
              orphanedRecords++;
            }
          }
        }
      }
    } catch (error) {
      issues.push(`Error validating relationship: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }

    return {
      isValid: issues.length === 0 && orphanedRecords === 0,
      issues,
      orphanedRecords
    };
  }

  /**
   * Read every record matching `where`, paging with `options.skip` until
   * `metadata.totalRecords` is reached (or a page comes back empty).
   */
  private async getAllRecords(tableId: string, select: number[], where?: string): Promise<any[]> {
    const records: any[] = [];
    let skip = 0;

    for (;;) {
      // QuickBase leaves a query unsorted without sortBy, so skip paging needs a stable order.
      const body: any = { from: tableId, select, sortBy: [{ fieldId: 3, order: 'ASC' }], options: { skip } };
      if (where) {
        body.where = where;
      }
      const response = await this.axios.post('/records/query', body);

      const page: any[] = response.data?.data ?? [];
      records.push(...page);

      const total = response.data?.metadata?.totalRecords;
      if (page.length === 0 || typeof total !== 'number' || records.length >= total) {
        break;
      }
      skip += page.length;
    }

    return records;
  }

  async getRelationshipDetails(tableId: string, includeFields: boolean = true): Promise<any> {
    try {
      const relationships = await this.getRelationships(tableId);
      const tableInfo = await this.getTableInfo(tableId);

      const result = {
        tableId,
        tableName: tableInfo.name,
        relationships: [] as any[]
      };

      for (const relationship of relationships) {
        const relationshipDetail: any = {
          parentTableId: relationship.parentTableId,
          childTableId: relationship.childTableId,
          // The API returns the foreign key as an optional object, not a bare id.
          // A relationship's own id is that field's id.
          foreignKeyFieldId: relationship.foreignKeyField?.id ?? relationship.id,
          type: 'one-to-many' // QuickBase primarily supports one-to-many
        };

        if (includeFields) {
          // Lookup fields sit on the child table, summary fields on the parent.
          relationshipDetail.foreignKeyField = relationship.foreignKeyField;
          relationshipDetail.lookupFields = relationship.lookupFields ?? [];
          relationshipDetail.summaryFields = relationship.summaryFields ?? [];
        }

        result.relationships.push(relationshipDetail);
      }

      return result;
    } catch (error) {
      console.error(`Error getting relationship details: ${formatErrorForLog(error)}`);
      throw error;
    }
  }

  private static readonly FIELD_TYPE_ALIASES: Record<string, string> = {
    text_choice: 'text-multiple-choice',
    text_multiline: 'text-multi-line',
    richtext: 'rich-text',
    multiselect: 'multitext'
  };

  private static readonly API_FIELD_TYPES = new Set([
    'text', 'text-multiple-choice', 'text-multi-line', 'rich-text', 'numeric', 'currency', 'rating', 'percent',
    'multitext', 'email', 'url', 'duration', 'date', 'datetime', 'timestamp', 'timeofday', 'checkbox', 'user',
    'multiuser', 'address', 'phone', 'file'
  ]);

  /**
   * Create a junction table linking two parent tables. Everything is validated
   * before the table is created. If a later step fails the table is left in
   * place and the error names it, so nothing is deleted behind the caller's back.
   */
  async createJunctionTable(
    junctionTableName: string,
    table1Id: string,
    table2Id: string,
    table1FieldLabel: string,
    table2FieldLabel: string,
    additionalFields?: Array<{ label: string; fieldType: string }>
  ): Promise<{ junctionTableId: string; table1ReferenceFieldId: number; table2ReferenceFieldId: number }> {
    // Validate everything before the first write.
    await this.getTableInfo(table1Id);
    await this.getTableInfo(table2Id);

    const extras = (additionalFields ?? []).map(field => {
      const apiType = QuickBaseClient.FIELD_TYPE_ALIASES[field.fieldType] ?? field.fieldType;
      if (!QuickBaseClient.API_FIELD_TYPES.has(apiType)) {
        throw new Error(
          `Unsupported junction table field type "${field.fieldType}" for field "${field.label}"`
        );
      }
      return { label: field.label, fieldType: apiType };
    });

    const labels = [table1FieldLabel, table2FieldLabel, ...extras.map(f => f.label)];
    if (labels.some(label => typeof label !== 'string' || label.trim() === '')) {
      throw new Error('Junction table field labels must not be empty');
    }
    const normalized = labels.map(label => label.trim().toLowerCase());
    const repeated = normalized.find((label, i) => normalized.indexOf(label) !== i);
    if (repeated !== undefined) {
      throw new Error(`Junction table field labels must be unique (ignoring case); "${repeated}" is repeated`);
    }

    const junctionTableId = await this.createTable({
      name: junctionTableName,
      description: `Junction table for many-to-many relationship between tables ${table1Id} and ${table2Id}`
    });

    let step = 'creating the first relationship';
    try {
      const first = await this.createRelationship(table1Id, junctionTableId, { foreignKeyFieldLabel: table1FieldLabel });
      const table1ReferenceFieldId: number = first.id;

      step = 'creating the second relationship';
      const second = await this.createRelationship(table2Id, junctionTableId, { foreignKeyFieldLabel: table2FieldLabel });
      const table2ReferenceFieldId: number = second.id;

      step = 'marking the foreign key fields required';
      await this.updateField(junctionTableId, table1ReferenceFieldId, { required: true });
      await this.updateField(junctionTableId, table2ReferenceFieldId, { required: true });

      for (const field of extras) {
        step = `creating field "${field.label}"`;
        await this.createField(junctionTableId, {
          label: field.label,
          fieldType: field.fieldType as any,
          required: false,
          unique: false
        });
      }

      return { junctionTableId, table1ReferenceFieldId, table2ReferenceFieldId };
    } catch (error) {
      const status = (error as { response?: { status?: number } } | null)?.response?.status;
      const whatNext = isUnconfirmedStatus(status)
        ? 'The table was left in place. The failed step may have succeeded, so check the table before you ' +
          'finish the setup by hand, or delete it with quickbase_delete_table.'
        : 'The table was left in place; delete it with quickbase_delete_table or finish the setup by hand.';
      const message =
        `Junction table ${junctionTableId} was created but ${step} failed: ${formatErrorForLog(error)}. ${whatNext}`;
      console.error(`Error creating junction table: ${message}`);
      throw new Error(message);
    }
  }

  // ========== REPORT METHODS ==========

  async getReports(tableId: string): Promise<any[]> {
    const response = await this.axios.get('/reports', {
      params: { tableId }
    });
    return response.data;
  }

  async runReport(reportId: string, tableId: string): Promise<any[]> {
    const response = await this.axios.post('/records/query', {
      from: tableId,
      options: {
        reportId
      }
    });
    return response.data.data;
  }

  // ========== UTILITY METHODS ==========

  /**
   * Verify that the configured credentials can successfully reach the QuickBase API.
   * @returns `true` if the connection succeeds; `false` otherwise.
   */
  async testConnection(): Promise<boolean> {
    try {
      await this.getAppInfo();
      return true;
    } catch (error) {
      return false;
    }
  }

  /**
   * Search records in a table for a given text term using QuickBase's CT (contains) operator.
   *
   * @param tableId    - Table to search.
   * @param searchTerm - Text to search for (trimmed to 200 characters and sanitised automatically).
   * @param fieldIds   - Field IDs to search within.  When omitted, falls back to fields **6 and 7**,
   *   which are the first two custom text fields in a *default* QuickBase table layout.
   *   For tables with a different schema this default may miss records or search the wrong fields;
   *   always supply explicit `fieldIds` for anything other than a brand-new default table.
   */
  async searchRecords(tableId: string, searchTerm: string, fieldIds?: number[]): Promise<any[]> {
    const sanitizedSearchTerm = String(searchTerm)
      .slice(0, 200)
      .replace(/[\r\n]/g, ' ')
      .replace(/'/g, "\\'");

    const whereClause = fieldIds 
      ? fieldIds.map(fieldId => `{${fieldId}.CT.'${sanitizedSearchTerm}'}`).join('OR')
      : `{6.CT.'${sanitizedSearchTerm}'}OR{7.CT.'${sanitizedSearchTerm}'}`; // Common text fields

    return this.getRecords(tableId, { where: whereClause });
  }

  // ========== BULK OPERATIONS ==========

  /**
   * Upsert (insert-or-update) multiple records using a common key field.
   *
   * ⚠️  **Breaking change from prior API**: the previous signature accepted
   * per-record `keyField` properties inside each record object:
   * ```
   * upsertRecords(tableId, [{ keyField: 4, keyValue: 'x', data: {...} }])
   * ```
   * This was redesigned because QuickBase requires **one** merge field for the
   * entire batch; per-record merge fields are not supported by the API.  The
   * new signature is:
   * ```
   * upsertRecords(tableId, 4, [{ keyValue: 'x', data: {...} }])
   * ```
   *
   * @param tableId      - Target table ID.
   * @param mergeFieldId - Field ID used as the upsert key for **all** records in this batch.
   *   All records must share the same merge field; QuickBase does not support per-record
   *   merge fields within a single batch request.
   * @param records      - Array of records to upsert.
   */
  async upsertRecords(
    tableId: string,
    mergeFieldId: number,
    records: Array<{ keyValue: unknown; data: Record<string, unknown> }>
  ): Promise<any> {
    return await this.axios.post('/records', {
      to: tableId,
      data: records.map(({ keyValue, data }) => ({
        [mergeFieldId]: { value: keyValue },
        ...data
      })),
      mergeFieldId
    });
  }

  // ========== WEBHOOK METHODS ==========

  async createWebhook(tableId: string, webhook: {
    label: string;
    description?: string;
    webhookUrl: string;
    webhookEvents: string; // 'a' (add), 'd' (delete), 'm' (modify) - can be combined like 'amd'
    messageFormat?: 'XML' | 'JSON' | 'RAW';
    messageBody?: string;
    webhookHeaders?: Record<string, string>;
    httpMethod?: 'POST' | 'GET' | 'PUT' | 'PATCH' | 'DELETE';
    triggerFields?: number[]; // Only trigger on changes to specific fields
  }): Promise<string> {
    try {
      QuickBaseClient.validateWebhookUrl(webhook.webhookUrl);

      let inner = `\n  <label>${this.escapeXml(webhook.label)}</label>`;

      if (webhook.description) {
        inner += `\n  <description>${this.escapeXml(webhook.description)}</description>`;
      }

      inner += `\n  <webhookUrl>${this.escapeXml(webhook.webhookUrl)}</webhookUrl>`;
      inner += `\n  <webhookEvent>${this.escapeXml(webhook.webhookEvents)}</webhookEvent>`;

      if (webhook.messageFormat) {
        inner += `\n  <webhookMessageFormat>${this.escapeXml(webhook.messageFormat)}</webhookMessageFormat>`;
      }

      if (webhook.messageBody) {
        inner += `\n  <webhookMessage>${this.escapeXml(webhook.messageBody)}</webhookMessage>`;
      }

      if (webhook.httpMethod) {
        inner += `\n  <webhookHTTPVerb>${this.escapeXml(webhook.httpMethod)}</webhookHTTPVerb>`;
      }

      if (webhook.webhookHeaders && Object.keys(webhook.webhookHeaders).length > 0) {
        const headerEntries = Object.entries(webhook.webhookHeaders);
        inner += `\n  <webhookHeaderCount>${headerEntries.length}</webhookHeaderCount>`;
        headerEntries.forEach(([key, value], index) => {
          inner += `\n  <webhookHeaderKey${index + 1}>${this.escapeXml(key)}</webhookHeaderKey${index + 1}>`;
          inner += `\n  <webhookHeaderValue${index + 1}>${this.escapeXml(value)}</webhookHeaderValue${index + 1}>`;
        });
      }

      if (webhook.triggerFields && webhook.triggerFields.length > 0) {
        inner += `\n  <tfidsWhich>TRUE</tfidsWhich>`;
        webhook.triggerFields.forEach(fieldId => {
          inner += `\n  <tfids>${fieldId}</tfids>`;
        });
      }

      // Legacy XML API lives at https://{realm}/db/{tableId}, NOT at api.quickbase.com/v1
      const data = await this.callLegacyXmlApi(tableId, 'API_Webhooks_Create', inner);
      return data.webhookId || data.id;
    } catch (error) {
      console.error(`Error creating webhook: ${formatErrorForLog(error)}`);
      throw error;
    }
  }

  /**
   * List all webhooks in the app, optionally filtered to a specific table.
   *
   * Uses the REST API `GET /apps/{appId}/events` endpoint — the only officially
   * supported read path for webhook metadata. There is no per-table list endpoint
   * in the QuickBase REST or legacy XML APIs.
   */
  async listWebhooks(tableId?: string): Promise<any[]> {
    try {
      const response = await this.axios.get(`/apps/${this.config.appId}/events`);
      const events: any[] = Array.isArray(response.data) ? response.data : [];
      const webhooks = events.filter((e: any) => e.type === 'webhook');
      // Note: the REST /events endpoint does not expose webhook URL, HTTP verb,
      // trigger event, or message format. These fields are not available via any
      // accessible QB API (the XML API_Webhooks_GetInfo action does not exist in
      // this realm). Returned fields: name, owner, isActive, tableId, type.
      return webhooks;
    } catch (error) {
      console.error(`Error listing webhooks: ${formatErrorForLog(error)}`);
      throw error;
    }
  }

  async getWebhook(tableId: string, webhookId: string): Promise<any> {
    try {
      // Legacy XML API — action name per QuickBase XML API documentation pattern.
      const data = await this.callLegacyXmlApi(
        tableId,
        'API_Webhooks_GetInfo',
        `\n  <webhookId>${this.escapeXml(webhookId)}</webhookId>`
      );
      return data;
    } catch (error) {
      console.error(`Error getting webhook: ${formatErrorForLog(error)}`);
      throw error;
    }
  }

  async deleteWebhook(tableId: string, webhookId: string): Promise<void> {
    try {
      // API_Webhooks_Delete requires a comma-separated `actionIDList` parameter,
      // not `webhookId` — see https://help.quickbase.com/docs/api-webhooks-delete
      await this.callLegacyXmlApi(
        tableId,
        'API_Webhooks_Delete',
        `\n  <actionIDList>${this.escapeXml(webhookId)}</actionIDList>`
      );
    } catch (error) {
      console.error(`Error deleting webhook: ${formatErrorForLog(error)}`);
      throw error;
    }
  }

  async testWebhook(webhookUrl: string, testPayload: Record<string, any>, headers?: Record<string, string>): Promise<any> {
    try {
      QuickBaseClient.validateWebhookUrl(webhookUrl);

      const config: AxiosRequestConfig = {
        headers: {
          'Content-Type': 'application/json',
          ...(headers ?? {})
        },
        timeout: 10_000 // 10-second timeout for test requests
      };

      const response = await axios.post(webhookUrl, testPayload, config);
      return {
        success: true,
        statusCode: response.status,
        data: response.data
      };
    } catch (error) {
      return {
        success: false,
        error: formatErrorForLog(error),
        statusCode: axios.isAxiosError(error) ? error.response?.status : undefined
      };
    }
  }

  // ========== NOTIFICATION METHODS ==========

  async createNotification(tableId: string, notification: {
    label: string;
    description?: string;
    notificationEvent: string; // 'add', 'modify', 'delete'
    recipientEmail: string;
    messageSubject: string;
    messageBody: string;
    includeAllFields?: boolean;
    triggerFields?: number[];
  }): Promise<string> {
    try {
      let inner = `\n  <label>${this.escapeXml(notification.label)}</label>`;

      if (notification.description) {
        inner += `\n  <description>${this.escapeXml(notification.description)}</description>`;
      }

      inner += `\n  <notificationEvent>${this.escapeXml(notification.notificationEvent)}</notificationEvent>`;
      inner += `\n  <recipientEmail>${this.escapeXml(notification.recipientEmail)}</recipientEmail>`;
      inner += `\n  <messageSubject>${this.escapeXml(notification.messageSubject)}</messageSubject>`;
      inner += `\n  <messageBody>${this.escapeXml(notification.messageBody)}</messageBody>`;

      if (notification.includeAllFields) {
        inner += `\n  <includeAllFields>TRUE</includeAllFields>`;
      }

      if (notification.triggerFields && notification.triggerFields.length > 0) {
        inner += `\n  <tfidsWhich>TRUE</tfidsWhich>`;
        notification.triggerFields.forEach(fieldId => {
          inner += `\n  <tfids>${fieldId}</tfids>`;
        });
      }

      // Legacy XML API lives at https://{realm}/db/{tableId}, NOT at api.quickbase.com/v1
      const data = await this.callLegacyXmlApi(tableId, 'API_SetNotification', inner);
      return data.notificationId || data.id;
    } catch (error) {
      console.error(`Error creating notification: ${formatErrorForLog(error)}`);
      throw error;
    }
  }

  /**
   * List all email-notification events in the app.
   *
   * Uses the REST API `GET /apps/{appId}/events` endpoint — the only officially
   * supported read path for notification metadata in the QuickBase REST API.
   * The `tableId` parameter is accepted for API compatibility but the REST event
   * endpoint does not expose per-table filtering.
   */
  async listNotifications(tableId?: string): Promise<any[]> {
    try {
      const response = await this.axios.get(`/apps/${this.config.appId}/events`);
      const events: any[] = Array.isArray(response.data) ? response.data : [];
      return events.filter((e: any) => e.type === 'email-notification');
    } catch (error) {
      console.error(`Error listing notifications: ${formatErrorForLog(error)}`);
      throw error;
    }
  }

  async deleteNotification(tableId: string, notificationId: string): Promise<void> {
    try {
      // Legacy XML API lives at https://{realm}/db/{tableId}, NOT at api.quickbase.com/v1
      await this.callLegacyXmlApi(
        tableId,
        'API_DeleteNotification',
        `\n  <notificationId>${this.escapeXml(notificationId)}</notificationId>`
      );
    } catch (error) {
      console.error(`Error deleting notification: ${formatErrorForLog(error)}`);
      throw error;
    }
  }

  // ========== HELPER METHODS ==========

  /**
   * Validate that a webhook URL is safe to call (SSRF prevention).
   * Rules: must use HTTPS; must not target localhost, loopback, or any
   * RFC-1918 / link-local / shared-address IPv4 range, or any private/
   * reserved IPv6 range.
   *
   * ⚠️  DNS-rebinding limitation: this validation checks the URL text at
   * call time. It cannot defend against an attacker who initially resolves
   * a domain to a public IP, passes validation, and then changes their DNS
   * to redirect subsequent requests to a private address. This is an inherent
   * limitation of URL-based pre-flight validation. Full protection would
   * require resolving the hostname and re-checking the resulting IP just
   * before every HTTP request, which is outside the scope of this
   * implementation.
   *
   * @throws {Error} if the URL fails any validation check.
   */
  private static validateWebhookUrl(rawUrl: string): void {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error(`Invalid webhook URL: "${rawUrl}"`);
    }

    if (parsed.protocol !== 'https:') {
      throw new Error('Webhook URL must use the HTTPS scheme.');
    }

    const hostname = parsed.hostname.toLowerCase();

    if (hostname === 'localhost' || hostname === '::1') {
      throw new Error('Webhook URL targets a blocked address (localhost).');
    }

    const ipv4Match = hostname.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (ipv4Match) {
      const [a, b] = ipv4Match.slice(1, 3).map(Number);
      const isPrivate =
        a === 10 ||                              // 10.0.0.0/8
        (a === 172 && b >= 16 && b <= 31) ||     // 172.16.0.0/12
        (a === 192 && b === 168) ||              // 192.168.0.0/16
        a === 127 ||                             // 127.0.0.0/8 loopback
        (a === 169 && b === 254) ||              // 169.254.0.0/16 link-local
        (a === 100 && b >= 64 && b <= 127) ||    // 100.64.0.0/10 shared
        a === 0;                                 // 0.0.0.0/8
      if (isPrivate) {
        throw new Error(
          `Webhook URL targets a private or reserved IP address (${hostname}). ` +
          'Only publicly routable HTTPS endpoints are permitted.'
        );
      }
    }

    // IPv6 private/reserved range checks (the ::1 loopback is already handled above).
    if (hostname.includes(':')) {
      const isPrivateIPv6 =
        hostname === '::' ||                   // unspecified address
        /^fe[89ab]/i.test(hostname) ||         // fe80::/10 link-local (fe80–febf)
        /^f[cd]/i.test(hostname);              // fc00::/7 unique-local (fc00–fdff)
      if (isPrivateIPv6) {
        throw new Error(
          `Webhook URL targets a private or reserved IPv6 address (${hostname}). ` +
          'Only publicly routable HTTPS endpoints are permitted.'
        );
      }
    }
  }

  /**
   * Call the QuickBase legacy XML API.
   *
   * The legacy API lives at `https://{realm}/db/{tableId}?a={action}` — a completely
   * different hostname and path from the REST API at `https://api.quickbase.com/v1`.
   * Authentication is supplied via `<usertoken>` inside the XML body.
   *
   * @param tableId - The QuickBase table ID (dbid).
   * @param action  - The XML API action name, e.g. `API_Webhooks_Create`.
   * @param inner   - Additional XML elements to embed after `<usertoken>`.
   * @returns Parsed response data from QuickBase.
   */
  private async callLegacyXmlApi(tableId: string, action: string, inner = ''): Promise<any> {
    const url = `https://${this.config.realm}/db/${tableId}?a=${action}`;
    const body = this.buildXmlBody(
      `\n  <usertoken>${this.escapeXml(this.config.userToken)}</usertoken>${inner}`
    );
    try {
      const response = await axios.post(url, body, {
        headers: { 'Content-Type': 'application/xml' },
        timeout: this.config.timeout
      });
      return response.data;
    } catch (error) {
      // These calls do not pass through the interceptor, so a write is marked here.
      const failed = error as { message: string; response?: { status?: number } };
      if (action !== 'API_Webhooks_GetInfo' && isUnconfirmedStatus(failed.response?.status)) {
        failed.message += MAY_HAVE_RUN_NOTE;
      }
      throw error;
    }
  }

  /**
   * Wrap inner XML elements in a standard QuickBase XML API request envelope.
   * @param inner - XML element strings to embed inside `<qdbapi>`. Defaults to empty.
   */
  private buildXmlBody(inner = ''): string {
    return `<?xml version="1.0" encoding="UTF-8"?>\n<qdbapi>${inner}\n</qdbapi>`;
  }

  private escapeXml(str: string): string {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  /**
   * Extract a plain-text value from an XML element using a simple regex.
   * Safe for flat single-occurrence text nodes; not a full XML parser.
   */
  /**
   * Extract a plain-text value from an XML element using a simple regex.
   * Safe for flat single-occurrence text nodes; not a full XML parser.
   *
   * The `tag` parameter is escaped before being embedded in the RegExp so
   * that callers cannot accidentally (or maliciously) inject regex syntax.
   */
  private extractXmlField(xml: unknown, tag: string): string | undefined {
    if (typeof xml !== 'string') return undefined;
    const escapedTag = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\\$&');
    const m = xml.match(new RegExp(`<${escapedTag}[^>]*>([^<]*)</${escapedTag}>`, 'i'));
    return m?.[1];
  }

  // ========== RELAY CLIENT ==========

  /**
   * Inject the relay client after construction (avoids circular dependency).
   * It is wrapped so every relay answer has its secrets masked before any
   * pipeline method sees it: this is the only way relay data enters the client.
   */
  setRelayClient(relay: RelayTransport): void {
    this.relayClient = withSecretRedaction(relay);
  }

  private requireRelay(): RelayTransport {
    if (!this.relayClient) {
      throw new Error('Pipeline relay client is not configured. Ensure the relay server started successfully.');
    }
    return this.relayClient;
  }

  /**
   * Unwrap a relay result, throwing a descriptive McpError on non-2xx status or
   * network-level errors (status === 0). Keeps all pipeline methods DRY.
   */
  private unwrapRelayResult(result: { status: number; data: unknown; error?: string }): unknown {
    if (result.error || result.status === 0 || result.status >= 400) {
      const detail = result.error
        ?? (result.data != null ? JSON.stringify(result.data) : 'no details returned');
      if (result.status === 403) {
        throw new McpError(
          ErrorCode.InternalError,
          `Pipeline API returned 403 Forbidden — you do not have permission to access this resource. If it belongs to another user, pass impersonateUserId (use quickbase_find_pipeline_users to look up their ID). Detail: ${detail}`
        );
      }
      throw new McpError(
        ErrorCode.InternalError,
        `Pipeline API error (HTTP ${result.status}): ${detail}`
      );
    }
    return result.data;
  }

  // ========== PIPELINE METHODS (Unofficial API — may break without notice) ==========

  async listPipelines(opts: {
    pageNumber?: number;
    pageSize?: number;
    realmWide?: boolean;
    /** Filter by QB Pipelines channel name(s), e.g. ["webhooks"] or ["quickbase"]. */
    channels?: string[];
    /** Filter by pipeline tag(s). */
    tags?: string[];
    impersonateUserId?: string;
    /** Client-side filter — return only pipelines whose trigger table ID matches. */
    filterByTableId?: string;
  } = {}): Promise<PipelinesPage> {
    const relay = this.requireRelay();
    const { pageNumber = 1, pageSize = 25, realmWide = false,
             channels = [], tags = [], impersonateUserId, filterByTableId } = opts;

    if (impersonateUserId) await this.startPipelineImpersonation(impersonateUserId);
    try {
      const result = await relay.request(
        `/api/v2/pipelines/query/paged?pageNumber=${pageNumber}&pageSize=${pageSize}`,
        'POST',
        { tags, channels, users: [], searchString: '', requestRealmPipelines: realmWide }
      );
      const data = this.unwrapRelayResult(result) as PipelinesPage;

      // Annotate cross-user pipelines when realmWide is used so callers know which users own them.
      if (realmWide && Array.isArray(data?.pipelines)) {
        const ownerIds = new Set<string>();
        for (const p of data.pipelines) {
          const rawId = (p as Record<string, unknown>)['ownerId'] ?? (p as Record<string, unknown>)['owner_id'];
          if (typeof rawId === 'string' && rawId) ownerIds.add(rawId);
          else if (typeof rawId === 'number') ownerIds.add(String(rawId));
        }
        if (ownerIds.size > 0) {
          data._impersonationHint =
            `These results include pipelines from multiple owners (IDs: ${[...ownerIds].join(', ')}). ` +
            `To access pipelines belonging to another user, pass impersonateUserId with their QB user ID. ` +
            `Use quickbase_find_pipeline_users to look up a user ID by name or email.`;
        }
      }

      // Client-side filter by trigger table ID (single page only — does not paginate)
      if (filterByTableId && Array.isArray(data?.pipelines)) {
        const before = data.pipelines.length;
        data.pipelines = data.pipelines.filter(p => {
          const raw = p as Record<string, unknown>;
          const tableId =
            (raw['triggerTableId'] as string | undefined) ??
            (raw['trigger_table_id'] as string | undefined) ??
            ((raw['trigger'] as Record<string, unknown> | undefined)?.['tableId'] as string | undefined) ??
            ((raw['trigger'] as Record<string, unknown> | undefined)?.['table_id'] as string | undefined) ??
            null;
          return tableId === filterByTableId;
        });
        data._filterNote =
          `Filtered from ${before} to ${data.pipelines.length} pipelines matching trigger table "${filterByTableId}". ` +
          `If no results appear, the list API may not expose trigger table IDs — ` +
          `use quickbase_get_pipeline on individual pipeline IDs to inspect their trigger tables directly.`;
      }

      return data;
    } finally {
      if (impersonateUserId) await this.endPipelineImpersonation().catch(() => {});
    }
  }

  async getPipelineDetail(pipelineId: string, impersonateUserId?: string): Promise<any> {
    const relay = this.requireRelay();
    if (impersonateUserId) await this.startPipelineImpersonation(impersonateUserId);
    try {
      const result = await relay.request(
        `/api/v2/pipelines/${encodeURIComponent(pipelineId)}/designer?open=true`,
        'GET'
      );
      const tree = this.unwrapRelayResult(result) as Record<string, unknown>;
      // Surface trigger summary at the top level for quick LLM access without parsing the full tree
      return { _trigger: extractTriggerInfo(tree), ...tree };
    } finally {
      if (impersonateUserId) await this.endPipelineImpersonation().catch(() => {});
    }
  }

  async getPipelineActivity(pipelineId: string, opts: {
    startDate?: string;
    endDate?: string;
    perPage?: number;
    impersonateUserId?: string;
    /** Narrow activity to runs triggered by a specific record. */
    recordId?: string;
  } = {}): Promise<any> {
    const relay = this.requireRelay();
    const { perPage = 25, impersonateUserId, recordId } = opts;

    const now = Math.floor(Date.now() / 1000);

    const startMs = opts.startDate ? new Date(opts.startDate).getTime() : NaN;
    if (opts.startDate && isNaN(startMs)) {
      throw new McpError(ErrorCode.InvalidParams, `Invalid startDate: "${opts.startDate}" is not a valid date`);
    }
    const endMs = opts.endDate ? new Date(opts.endDate).getTime() : NaN;
    if (opts.endDate && isNaN(endMs)) {
      throw new McpError(ErrorCode.InvalidParams, `Invalid endDate: "${opts.endDate}" is not a valid date`);
    }

    const start = opts.startDate ? Math.floor(startMs / 1000) : now - 7 * 86400;
    const end = opts.endDate ? Math.floor(endMs / 1000) : now;

    // Multi-value scope params must use append() — URLSearchParams constructor
    // would merge duplicate keys into a single value, losing 'pipe' and 'poller'.
    const qs = new URLSearchParams();
    qs.append('start', String(start));
    qs.append('end', String(end));
    qs.append('scope', 'pipe');
    qs.append('scope', 'poller');
    qs.append('scope', 'pipeline');
    qs.append('per_page', String(perPage));
    qs.append('pipeline_id', pipelineId);
    qs.append('pipeline_run_id', '');
    qs.append('offset', '');
    // Narrow activity to runs triggered by a specific record when recordId is set
    if (recordId != null) qs.append('record_id', String(recordId));

    if (impersonateUserId) await this.startPipelineImpersonation(impersonateUserId);
    try {
      const result = await relay.request(`/api/v2/activity?${qs.toString()}`, 'GET');
      const data = this.unwrapRelayResult(result) as Record<string, unknown>;
      if (Array.isArray(data?.items) && (data.items as unknown[]).length === 0) {
        data._note = 'No activity found in the requested time window. '
          + 'Try widening the date range or removing the recordId filter. '
          + 'Note: a 403 (permission denied) surfaces as an McpError, not an empty list.';
      }
      return data;
    } finally {
      if (impersonateUserId) await this.endPipelineImpersonation().catch(() => {});
    }
  }

  /**
   * Fetch the full step configuration for a single pipeline node.
   *
   * The standard `getPipelineDetail` (designer) endpoint returns the pipeline
   * tree with node IDs but omits step-level config (webhook URL, HTTP method,
   * request body, headers, field mappings). This method calls the step-level
   * endpoint directly so agents can inspect individual step settings without
   * falling back to the activity log.
   */
  async getPipelineStepConfig(pipelineId: string, stepId: string, impersonateUserId?: string): Promise<any> {
    const relay = this.requireRelay();
    if (impersonateUserId) await this.startPipelineImpersonation(impersonateUserId);
    try {
      const [fieldsResult, tablesResult] = await Promise.all([
        relay.request(
          `/api/pipelines/${encodeURIComponent(pipelineId)}/pipes/${encodeURIComponent(stepId)}/select/export_fields`,
          'GET'
        ),
        relay.request(
          `/api/pipelines/${encodeURIComponent(pipelineId)}/pipes/${encodeURIComponent(stepId)}/select/table`,
          'GET'
        ),
      ]);
      const fields = this.unwrapRelayResult(fieldsResult);
      const tables = this.unwrapRelayResult(tablesResult);
      return { fields, tables };
    } finally {
      if (impersonateUserId) await this.endPipelineImpersonation().catch(() => {});
    }
  }

  /**
   * Retrieve the YAML definition of a pipeline.
   * Returns the pipeline as a YAML string via /api/pipeohod/{id}.
   */
  async getPipelineYaml(pipelineId: string, impersonateUserId?: string): Promise<string> {
    const relay = this.requireRelay();
    if (impersonateUserId) await this.startPipelineImpersonation(impersonateUserId);
    try {
      const result = await relay.request(
        `/api/pipeohod/${encodeURIComponent(pipelineId)}`,
        'GET',
        undefined,
        undefined,
        'text'
      );
      if (result.status !== 200) {
        throw new Error(`Pipeline YAML fetch failed with status ${result.status}`);
      }
      return result.data as string;
    } finally {
      if (impersonateUserId) await this.endPipelineImpersonation().catch(() => {});
    }
  }

  async findPipelineUsers(query: string): Promise<any> {
    const relay = this.requireRelay();
    const result = await relay.request(
      `/api/realm/findmatchingusers/${encodeURIComponent(query)}`,
      'GET'
    );
    return this.unwrapRelayResult(result);
  }

  async startPipelineImpersonation(qbUserId: string): Promise<any> {
    const relay = this.requireRelay();
    // The shared relay serves every MCP process: hold its exclusive lock from here
    // until endPipelineImpersonation so no other process runs as this identity.
    await relay.acquireExclusive?.();
    let failure: unknown;
    let mayHaveRun = false; // the start may have reached the browser even though the call failed
    try {
      const result = await relay.request(
        '/api/impersonation/realm/start',
        'POST',
        { qb_user_id: qbUserId }
      );
      // Status 0 is a network-level failure: the browser's fetch may have reached QuickBase and lost the answer.
      mayHaveRun = result.status === 0;
      return this.unwrapRelayResult(result);
    } catch (err) {
      failure = err;
      const kind = (err as { kind?: string } | null)?.kind; // RelayError.kind: set by the shared relay's transport
      const neverSent = kind !== undefined && ['not_active', 'invalid', 'busy'].includes(kind);
      if (kind !== undefined) mayHaveRun = !neverSent;
      else mayHaveRun = mayHaveRun || !(err instanceof McpError); // an HTTP error answer (McpError) means nothing started
    }
    // Release the lock only when no impersonation can be left running: undo a start that may have
    // run, and keep the lock if the undo fails too (the daemon ends it when the hold expires), because
    // releasing with an impersonation active would let another session run as this identity.
    try {
      if (mayHaveRun) this.unwrapRelayResult(await relay.request('/api/impersonation/end', 'POST', {}));
      await relay.releaseExclusive?.();
    } catch {
      /* keep the lock */
    }
    throw failure;
  }

  async endPipelineImpersonation(): Promise<any> {
    const relay = this.requireRelay();
    // Release the shared lock only once the impersonation is known to be over. If this
    // request fails the browser may still be impersonating, so the lock stays held and the
    // daemon retries the end when the hold expires; releasing now would let another session
    // run as the impersonated user.
    const result = await relay.request('/api/impersonation/end', 'POST', {});
    const unwrapped = this.unwrapRelayResult(result);
    await relay.releaseExclusive?.().catch(() => {});
    return unwrapped;
  }

  // ── Step config and trigger summary helpers ─────────────────────────────

  /**
   * Lightweight trigger summary — extracts trigger table, event type,
   * watched fields, and filter conditions from the pipeline designer tree.
   * Convenience wrapper: calls the same designer endpoint as getPipelineDetail
   * but returns only the trigger block.
   */
  async getPipelineTriggerSummary(pipelineId: string, impersonateUserId?: string): Promise<any> {
    const relay = this.requireRelay();
    if (impersonateUserId) await this.startPipelineImpersonation(impersonateUserId);
    try {
      const result = await relay.request(
        `/api/v2/pipelines/${encodeURIComponent(pipelineId)}/designer?open=true`,
        'GET'
      );
      const tree = this.unwrapRelayResult(result) as Record<string, unknown>;
      return extractTriggerInfo(tree);
    } finally {
      if (impersonateUserId) await this.endPipelineImpersonation().catch(() => {});
    }
  }

  /**
   * Batch fetch step configs for multiple steps in one call,
   * reducing round-trips when inspecting several steps at once.
   */
  async batchGetPipelineSteps(
    steps: Array<{ pipelineId: string; stepId: string }>,
    impersonateUserId?: string,
    { concurrency = 5 }: { concurrency?: number } = {}
  ): Promise<Array<{ pipelineId: string; stepId: string; config?: unknown; error?: string }>> {
    if (impersonateUserId) await this.startPipelineImpersonation(impersonateUserId);
    try {
      const results = await pLimit(concurrency, steps.map(({ pipelineId, stepId }) => async () => {
        try {
          const config = await this.getPipelineStepConfig(pipelineId, stepId);
          return { pipelineId, stepId, config };
        } catch (err) {
          return { pipelineId, stepId, error: err instanceof Error ? err.message : String(err) };
        }
      }));
      return results;
    } finally {
      if (impersonateUserId) await this.endPipelineImpersonation().catch(() => {});
    }
  }
}

/**
 * Minimal concurrency limiter. Runs `tasks` with at most `limit` in flight
 * at the same time, preserving the original order in the returned array.
 */
async function pLimit<T>(limit: number, tasks: Array<() => Promise<T>>): Promise<T[]> {
  const results: T[] = new Array(tasks.length);
  let next = 0;

  async function worker(): Promise<void> {
    while (next < tasks.length) {
      const idx = next++;
      results[idx] = await tasks[idx]();
    }
  }

  const concurrency = Math.max(1, Math.min(limit, tasks.length));
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return results;
}

/**
 * Extract a concise trigger summary from the raw pipeline designer tree.
 * The QB pipeline tree stores trigger info in various shapes depending on
 * channel type; this helper normalises the most common ones.
 */
function extractTriggerInfo(tree: Record<string, unknown>): Record<string, unknown> {
  // Shape 1: top-level trigger object
  if (tree['trigger'] && typeof tree['trigger'] === 'object') {
    return tree['trigger'] as Record<string, unknown>;
  }
  // Shape 2: nodes/steps array — find the node with type containing 'trigger'
  const nodes = (tree['nodes'] ?? tree['steps'] ?? []) as Record<string, unknown>[];
  const triggerNode = nodes.find(n =>
    String(n['type'] ?? '').toLowerCase().includes('trigger') ||
    String(n['nodeType'] ?? '').toLowerCase().includes('trigger') ||
    String(n['role'] ?? '') === 'trigger'
  );
  if (triggerNode) {
    return {
      table: triggerNode['tableId'] ?? triggerNode['table_id'] ?? null,
      event: triggerNode['event'] ?? triggerNode['triggerType'] ?? null,
      fields: triggerNode['fields'] ?? triggerNode['watchedFields'] ?? null,
      condition: triggerNode['condition'] ?? triggerNode['filter'] ?? null,
      _raw: triggerNode,
    };
  }
  // Shape 3: flat trigger fields at tree root
  if (tree['triggerTableId'] ?? tree['triggerType']) {
    return {
      table: tree['triggerTableId'] ?? tree['trigger_table_id'] ?? null,
      event: tree['triggerType'] ?? tree['trigger_type'] ?? null,
      fields: tree['triggerFields'] ?? tree['trigger_fields'] ?? null,
      condition: tree['triggerCondition'] ?? tree['trigger_condition'] ?? null,
    };
  }
  return { _note: 'Trigger info not found in expected locations. Inspect the full pipeline tree.' };
}