import type { QuickBaseClient } from '../quickbase/client.js';
import {
  CreateRelationshipSchema,
  CreateAdvancedRelationshipSchema,
  CreateLookupFieldSchema,
  ValidateRelationshipSchema
} from './index.js';

type ParseArgs = <T>(toolName: string, schema: { parse: (input: unknown) => T }, args: unknown) => T;
type GetClient = (appId: string) => QuickBaseClient;

/** Handlers for the relationship tools that write or validate; each takes raw args and returns reply text. */
export function createRelationshipHandlers(
  getClient: GetClient,
  parseArgs: ParseArgs
): Record<string, (args: unknown) => Promise<string>> {
  return {
    quickbase_create_relationship: async (args) => {
      const a = parseArgs('quickbase_create_relationship', CreateRelationshipSchema, args);
      const relationship = await getClient(a.appId).createRelationship(a.parentTableId, a.childTableId, {
        foreignKeyFieldLabel: a.foreignKeyFieldLabel,
        lookupFieldIds: a.lookupFieldIds
      });
      const lookupIds = (relationship.lookupFields ?? []).map((f: any) => f.id);
      const lookupNote = lookupIds.length > 0 ? ` and lookup field ID(s): ${lookupIds.join(', ')}` : '';
      return `Relationship created between ${a.parentTableId} and ${a.childTableId}. New foreign key field ID: ${relationship.id}${lookupNote}`;
    },

    quickbase_create_advanced_relationship: async (args) => {
      const a = parseArgs('quickbase_create_advanced_relationship', CreateAdvancedRelationshipSchema, args);
      return JSON.stringify(
        await getClient(a.appId).createAdvancedRelationship(
          a.parentTableId, a.childTableId, a.referenceFieldLabel,
          a.lookupFields
        ),
        null, 2
      );
    },

    quickbase_create_lookup_field: async (args) => {
      const a = parseArgs('quickbase_create_lookup_field', CreateLookupFieldSchema, args);
      const lookupFieldId = await getClient(a.appId).createLookupField(
        a.childTableId, a.parentTableId, a.referenceFieldId, a.parentFieldId, a.lookupFieldLabel
      );
      return `Lookup field created with ID: ${lookupFieldId}`;
    },

    quickbase_validate_relationship: async (args) => {
      const a = parseArgs('quickbase_validate_relationship', ValidateRelationshipSchema, args);
      return JSON.stringify(
        await getClient(a.appId).validateRelationship(a.parentTableId, a.childTableId, a.foreignKeyFieldId),
        null, 2
      );
    }
  };
}
