import { QuickBaseClient } from '../src/quickbase/client';
import { QuickBaseConfig } from '../src/types/quickbase';
import axios from 'axios';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

describe('QuickBaseClient - Advanced Methods', () => {
  let client: QuickBaseClient;
  let mockAxiosInstance: any;
  const mockConfig: QuickBaseConfig = {
    realm: 'example.quickbase.com',
    userToken: 'token123',
    appId: 'bux123',
    timeout: 30000,
    maxRetries: 3
  };

  beforeEach(() => {
    jest.clearAllMocks();

    mockAxiosInstance = {
      get: jest.fn(),
      post: jest.fn(),
      put: jest.fn(),
      delete: jest.fn(),
      interceptors: {
        request: {
          use: jest.fn((success, error) => {})
        },
        response: {
          use: jest.fn((success, error) => {})
        }
      },
      defaults: {
        headers: {
          post: {},
          put: {},
          patch: {}
        }
      }
    };

    mockedAxios.create.mockReturnValue(mockAxiosInstance);
    client = new QuickBaseClient(mockConfig);
  });

  describe('Advanced Relationship Methods', () => {
    const fkField = (id: number, masterTableId = 'bux123') => ({
      id, label: 'Company', fieldType: 'numeric',
      properties: { foreignKey: true, masterTableId, masterTableKeyFid: 3 }
    });
    const lookupField = (id: number, ref: number, target: number, label = 'Default lookup') => ({
      id, label, fieldType: 'text', mode: 'lookup',
      properties: { lookupReferenceFieldId: ref, lookupTargetFieldId: target }
    });
    const postedUrls = () => mockAxiosInstance.post.mock.calls.map((c: any[]) => c[0]);

    describe('createAdvancedRelationship', () => {
      const relationshipResponse = {
        id: 10, parentTableId: 'bux123', childTableId: 'bux124', isCrossApp: false,
        foreignKeyField: { id: 10, label: 'Company Reference', type: 'numeric' },
        lookupFields: [{ id: 11, label: 'Name', type: 'text' }]
      };

      const route = (childFields: any[]) => {
        mockAxiosInstance.get.mockImplementation(async (_url: string, cfg: any) => ({
          data: cfg.params.tableId === 'bux123' ? [{ id: 3 }, { id: 4 }, { id: 5 }] : childFields
        }));
        mockAxiosInstance.post.mockImplementation(async (url: string) =>
          url === '/tables/bux124/relationship' ? { data: relationshipResponse } : { data: {} }
        );
      };

      it('should create the relationship in one call and rename the new lookups, never posting /fields', async () => {
        route([fkField(10), lookupField(11, 10, 4)]);

        const result = await client.createAdvancedRelationship(
          'bux123', 'bux124', 'Company Reference',
          [{ parentFieldId: 4, childFieldLabel: 'Company Name' }]
        );

        expect(mockAxiosInstance.post).toHaveBeenNthCalledWith(1, '/tables/bux124/relationship', {
          parentTableId: 'bux123',
          foreignKeyField: { label: 'Company Reference' },
          lookupFieldIds: [4]
        });
        expect(mockAxiosInstance.post).toHaveBeenNthCalledWith(
          2, '/fields/11', { label: 'Company Name' }, { params: { tableId: 'bux124' } }
        );
        expect(postedUrls()).not.toContain('/fields');
        expect(result).toEqual({ referenceFieldId: 10, lookupFieldIds: [11] });
      });

      it('should return lookup ids in input order', async () => {
        route([fkField(10), lookupField(11, 10, 4), lookupField(12, 10, 5)]);

        const result = await client.createAdvancedRelationship(
          'bux123', 'bux124', 'Ref',
          [
            { parentFieldId: 5, childFieldLabel: 'Five' },
            { parentFieldId: 4, childFieldLabel: 'Four' }
          ]
        );

        expect(result.lookupFieldIds).toEqual([12, 11]);
      });

      it('should create only the relationship when no lookups are requested', async () => {
        route([]);

        const result = await client.createAdvancedRelationship('bux123', 'bux124', 'Parent', []);

        expect(mockAxiosInstance.post).toHaveBeenCalledTimes(1);
        expect(mockAxiosInstance.post).toHaveBeenCalledWith('/tables/bux124/relationship', {
          parentTableId: 'bux123',
          foreignKeyField: { label: 'Parent' }
        });
        expect(result).toEqual({ referenceFieldId: 10, lookupFieldIds: [] });
      });

      it('should reject a duplicate parentFieldId before any write', async () => {
        route([]);

        await expect(client.createAdvancedRelationship('bux123', 'bux124', 'Ref', [
          { parentFieldId: 4, childFieldLabel: 'A' },
          { parentFieldId: 4, childFieldLabel: 'B' }
        ])).rejects.toThrow(/Duplicate parentFieldId 4/);
        expect(mockAxiosInstance.post).not.toHaveBeenCalled();
      });

      it('should reject a parent field that does not exist before any write', async () => {
        route([]);

        await expect(client.createAdvancedRelationship('bux123', 'bux124', 'Ref', [
          { parentFieldId: 99, childFieldLabel: 'A' }
        ])).rejects.toThrow(/99.*not found in parent table bux123/);
        expect(mockAxiosInstance.post).not.toHaveBeenCalled();
      });

      it('should name the foreign key field when a later step fails', async () => {
        route([fkField(10), lookupField(11, 10, 4)]);
        mockAxiosInstance.post.mockImplementation(async (url: string) => {
          if (url === '/tables/bux124/relationship') return { data: relationshipResponse };
          throw new Error('rename refused');
        });

        await expect(client.createAdvancedRelationship('bux123', 'bux124', 'Ref', [
          { parentFieldId: 4, childFieldLabel: 'A' }
        ])).rejects.toThrow(/foreign key field id 10.*lookup field id\(s\) 11.*rename refused/);
      });

      it('should name every new lookup id when the first of two renames fails', async () => {
        route([fkField(10), lookupField(11, 10, 4), lookupField(12, 10, 5)]);
        mockAxiosInstance.post.mockImplementation(async (url: string) => {
          if (url === '/tables/bux124/relationship') return { data: relationshipResponse };
          throw new Error('rename refused');
        });

        await expect(client.createAdvancedRelationship('bux123', 'bux124', 'Ref', [
          { parentFieldId: 4, childFieldLabel: 'A' },
          { parentFieldId: 5, childFieldLabel: 'B' }
        ])).rejects.toThrow(/lookup field id\(s\) 11, 12.*rename refused/);
        expect(postedUrls().filter((u: string) => u.startsWith('/fields/'))).toEqual(['/fields/11']);
      });

      it('should name the lookups that were found when another lookup is missing', async () => {
        route([fkField(10), lookupField(12, 10, 5)]);

        await expect(client.createAdvancedRelationship('bux123', 'bux124', 'Ref', [
          { parentFieldId: 4, childFieldLabel: 'A' },
          { parentFieldId: 5, childFieldLabel: 'B' }
        ])).rejects.toThrow(/foreign key field id 10.*lookup field id\(s\) 11, 12.*parent field 4 appeared/);
        expect(postedUrls().filter((u: string) => u.startsWith('/fields/'))).toEqual([]);
      });

      it('should name the lookups from the relationship response when the child fields cannot be read', async () => {
        route([]);
        mockAxiosInstance.get.mockImplementation(async (_url: string, cfg: any) => {
          if (cfg.params.tableId === 'bux123') return { data: [{ id: 3 }, { id: 4 }] };
          throw new Error('read refused');
        });

        await expect(client.createAdvancedRelationship('bux123', 'bux124', 'Ref', [
          { parentFieldId: 4, childFieldLabel: 'A' }
        ])).rejects.toThrow(/foreign key field id 10.*lookup field id\(s\) 11.*read refused/);
      });

      it.each([
        ['empty', ''],
        ['whitespace-only', '   ']
      ])('should reject a %s childFieldLabel before any write', async (_name, label) => {
        route([]);

        await expect(client.createAdvancedRelationship('bux123', 'bux124', 'Ref', [
          { parentFieldId: 4, childFieldLabel: label }
        ])).rejects.toThrow(/non-empty childFieldLabel/);
        expect(mockAxiosInstance.post).not.toHaveBeenCalled();
      });

      it('should reject two equal childFieldLabels (compared trimmed) before any write', async () => {
        route([]);

        await expect(client.createAdvancedRelationship('bux123', 'bux124', 'Ref', [
          { parentFieldId: 4, childFieldLabel: 'Name' },
          { parentFieldId: 5, childFieldLabel: ' Name ' }
        ])).rejects.toThrow(/Duplicate childFieldLabel "Name"/);
        expect(mockAxiosInstance.post).not.toHaveBeenCalled();
      });

      it('should reject childFieldLabels that differ only in capitals before any write', async () => {
        route([]);

        await expect(client.createAdvancedRelationship('bux123', 'bux124', 'Ref', [
          { parentFieldId: 4, childFieldLabel: 'Name' },
          { parentFieldId: 5, childFieldLabel: 'NAME' }
        ])).rejects.toThrow(/Duplicate childFieldLabel "NAME".*ignoring case/);
        expect(mockAxiosInstance.post).not.toHaveBeenCalled();
      });

      it.each([
        ['as written', 'Company'],
        ['in other capitals and spacing', ' company ']
      ])('should reject a childFieldLabel equal to referenceFieldLabel %s before any write', async (_name, label) => {
        route([]);

        await expect(client.createAdvancedRelationship('bux123', 'bux124', 'Company', [
          { parentFieldId: 4, childFieldLabel: label }
        ])).rejects.toThrow(/repeats referenceFieldLabel/);
        expect(mockAxiosInstance.post).not.toHaveBeenCalled();
      });

      it('should rename the lookup that goes through its own foreign key, not one through another', async () => {
        // A lookup of the same parent field through a different foreign key (99) is listed first.
        route([lookupField(20, 99, 4), fkField(10), lookupField(11, 10, 4)]);

        const result = await client.createAdvancedRelationship(
          'bux123', 'bux124', 'Ref', [{ parentFieldId: 4, childFieldLabel: 'Company Name' }]
        );

        expect(result.lookupFieldIds).toEqual([11]);
        expect(postedUrls()).toContain('/fields/11');
        expect(postedUrls()).not.toContain('/fields/20');
      });
    });

    describe('createLookupField', () => {
      it('should add the lookup through the relationship update, then rename it', async () => {
        mockAxiosInstance.get
          .mockResolvedValueOnce({ data: [fkField(10)] })
          .mockResolvedValueOnce({ data: [fkField(10), lookupField(12, 10, 4)] });
        mockAxiosInstance.post.mockResolvedValue({ data: {} });

        const result = await client.createLookupField('bux124', 'bux123', 10, 4, 'Company Name');

        expect(mockAxiosInstance.post).toHaveBeenNthCalledWith(
          1, '/tables/bux124/relationship/10', { lookupFieldIds: [4] }
        );
        expect(mockAxiosInstance.post).toHaveBeenNthCalledWith(
          2, '/fields/12', { label: 'Company Name' }, { params: { tableId: 'bux124' } }
        );
        expect(postedUrls()).not.toContain('/fields');
        expect(result).toBe(12);
      });

      it('should refuse a lookup that already exists without renaming it', async () => {
        mockAxiosInstance.get.mockResolvedValue({ data: [fkField(10), lookupField(12, 10, 4)] });

        await expect(client.createLookupField('bux124', 'bux123', 10, 4, 'Company Name'))
          .rejects.toThrow(/already exists \(field 12\)/);
        expect(mockAxiosInstance.post).not.toHaveBeenCalled();
      });

      it.each([
        ['is missing', [], /not found/],
        ['is not a foreign key', [{ id: 10, label: 'Plain', fieldType: 'numeric', properties: {} }], /not a foreign key/],
        ['points at another table', [fkField(10, 'bux999')], /bux999/]
      ])('should throw before any write when the reference field %s', async (_name, fields, message) => {
        mockAxiosInstance.get.mockResolvedValue({ data: fields });

        await expect(client.createLookupField('bux124', 'bux123', 10, 4, 'X')).rejects.toThrow(message);
        expect(mockAxiosInstance.post).not.toHaveBeenCalled();
      });

      it('should throw when no new lookup appears', async () => {
        mockAxiosInstance.get.mockResolvedValue({ data: [fkField(10)] });
        mockAxiosInstance.post.mockResolvedValue({ data: {} });

        await expect(client.createLookupField('bux124', 'bux123', 10, 4, 'X'))
          .rejects.toThrow(/no new lookup field/);
      });

      it('should name the created lookup when the rename fails', async () => {
        mockAxiosInstance.get
          .mockResolvedValueOnce({ data: [fkField(10)] })
          .mockResolvedValueOnce({ data: [fkField(10), lookupField(12, 10, 4)] });
        mockAxiosInstance.post
          .mockResolvedValueOnce({ data: {} })
          .mockRejectedValueOnce(new Error('rename refused'));

        await expect(client.createLookupField('bux124', 'bux123', 10, 4, 'X'))
          .rejects.toThrow(/Lookup field 12 was created/);
      });

      it('should say the lookup was added when re-reading the child fields fails', async () => {
        mockAxiosInstance.get
          .mockResolvedValueOnce({ data: [fkField(10)] })
          .mockRejectedValueOnce(new Error('read refused'));
        mockAxiosInstance.post.mockResolvedValue({ data: {} });

        const rejection = client.createLookupField('bux124', 'bux123', 10, 4, 'Company Name');
        await expect(rejection).rejects.toThrow(
          /lookup of parent field 4 through foreign key 10 WAS added.*default label.*not renamed.*read refused/
        );
        expect(postedUrls()).toEqual(['/tables/bux124/relationship/10']);
      });

      it('should ignore a lookup of the same parent field through a different foreign key', async () => {
        const otherFkLookup = (id: number) => lookupField(id, 99, 4);
        mockAxiosInstance.get
          .mockResolvedValueOnce({ data: [otherFkLookup(20), fkField(10)] })
          .mockResolvedValueOnce({ data: [otherFkLookup(20), otherFkLookup(22), fkField(10), lookupField(21, 10, 4)] });
        mockAxiosInstance.post.mockResolvedValue({ data: {} });

        const result = await client.createLookupField('bux124', 'bux123', 10, 4, 'Company Name');

        expect(result).toBe(21);
        expect(postedUrls()).toContain('/fields/21');
        expect(postedUrls()).not.toContain('/fields/22');
      });
    });

    describe('createJunctionTable', () => {
      const route = () => {
        mockAxiosInstance.get.mockResolvedValue({ data: { id: 'bux123' } });
        let nextFk = 20;
        mockAxiosInstance.post.mockImplementation(async (url: string) => {
          if (url === '/tables') return { data: { id: 'bux125' } };
          if (url === '/tables/bux125/relationship') return { data: { id: nextFk++ } };
          if (url === '/fields') return { data: { id: 30 } };
          return { data: {} };
        });
      };

      it('should create the table, two relationships, required keys, then the extra fields', async () => {
        route();

        const result = await client.createJunctionTable(
          'JunctionTable', 'bux123', 'bux124', 'Parent Reference', 'Child Reference',
          [{ label: 'Quantity', fieldType: 'numeric' }, { label: 'Kind', fieldType: 'text_choice' }]
        );

        expect(result).toEqual({ junctionTableId: 'bux125', table1ReferenceFieldId: 20, table2ReferenceFieldId: 21 });
        expect(postedUrls()).toEqual([
          '/tables',
          '/tables/bux125/relationship',
          '/tables/bux125/relationship',
          '/fields/20',
          '/fields/21',
          '/fields',
          '/fields'
        ]);
        expect(mockAxiosInstance.post).toHaveBeenCalledWith('/tables/bux125/relationship', {
          parentTableId: 'bux123',
          foreignKeyField: { label: 'Parent Reference' }
        });
        expect(mockAxiosInstance.post).toHaveBeenCalledWith(
          '/fields/20', { required: true }, { params: { tableId: 'bux125' } }
        );
        expect(mockAxiosInstance.post).toHaveBeenCalledWith(
          '/fields',
          expect.objectContaining({ label: 'Kind', fieldType: 'text-multiple-choice' }),
          { params: { tableId: 'bux125' } }
        );
      });

      it('should look up both parent tables before creating the table', async () => {
        route();

        await client.createJunctionTable('J', 'bux123', 'bux124', 'A', 'B');

        expect(mockAxiosInstance.get).toHaveBeenCalledWith('/tables/bux123', expect.anything());
        expect(mockAxiosInstance.get).toHaveBeenCalledWith('/tables/bux124', expect.anything());
        const lastGet = Math.max(...mockAxiosInstance.get.mock.invocationCallOrder);
        const firstPost = Math.min(...mockAxiosInstance.post.mock.invocationCallOrder);
        expect(lastGet).toBeLessThan(firstPost);
      });

      it.each([
        ['an unsupported field type', 'A', 'B', [{ label: 'X', fieldType: 'reference' }], /Unsupported/],
        ['a lookup field type', 'A', 'B', [{ label: 'X', fieldType: 'lookup' }], /Unsupported/],
        ['a formula field type', 'A', 'B', [{ label: 'X', fieldType: 'formula' }], /Unsupported/],
        ['an empty label', 'A', '  ', undefined, /must not be empty/],
        ['duplicate key labels ignoring case', 'Link', 'link', undefined, /unique/],
        ['an extra label that repeats a key label', 'A', 'B', [{ label: 'a', fieldType: 'text' }], /unique/]
      ])('should reject %s before creating the table', async (_name, label1, label2, extras, message) => {
        route();

        await expect(client.createJunctionTable('J', 'bux123', 'bux124', label1, label2, extras as any))
          .rejects.toThrow(message);
        expect(mockAxiosInstance.post).not.toHaveBeenCalled();
      });

      it('should reject a missing parent table before creating the table', async () => {
        mockAxiosInstance.get.mockRejectedValue(new Error('Table not found'));

        await expect(client.createJunctionTable('J', 'bux123', 'bux124', 'A', 'B')).rejects.toThrow('Table not found');
        expect(mockAxiosInstance.post).not.toHaveBeenCalled();
      });

      it('should name the table, the failed step, and leave it in place when a later step fails', async () => {
        route();
        mockAxiosInstance.post.mockImplementation(async (url: string) => {
          if (url === '/tables') return { data: { id: 'bux125' } };
          if (url === '/tables/bux125/relationship' && mockAxiosInstance.post.mock.calls.length > 2) {
            throw new Error('second relationship refused');
          }
          return { data: { id: 20 } };
        });

        const failure = client.createJunctionTable('J', 'bux123', 'bux124', 'A', 'B');

        await expect(failure).rejects.toThrow(/bux125.*second relationship.*left in place.*quickbase_delete_table/);
        expect(mockAxiosInstance.delete).not.toHaveBeenCalled();
      });
    });
  });
  describe('Utility Methods', () => {
    describe('getReports', () => {
      it('should get all reports for a table', async () => {
        const reports = [
          { id: '1', name: 'Report 1', tableId: 'bux123' },
          { id: '2', name: 'Report 2', tableId: 'bux123' }
        ];

        mockAxiosInstance.get.mockResolvedValue({ data: reports });

        const result = await client.getReports('bux123');

        expect(Array.isArray(result)).toBe(true);
        expect(result.length).toBe(2);
      });
    });

    describe('runReport', () => {
      it('should run a report', async () => {
        mockAxiosInstance.post.mockResolvedValue({
          data: {
            data: [
              { recordId: 1, fields: { 3: 'John' } },
              { recordId: 2, fields: { 3: 'Jane' } }
            ]
          }
        });

        const result = await client.runReport('report1', 'bux123');

        expect(Array.isArray(result)).toBe(true);
        expect(result.length).toBe(2);
      });
    });

    describe('testConnection', () => {
      it('should test connection to QuickBase', async () => {
        mockAxiosInstance.get.mockResolvedValue({
          data: { dbId: 'bux123' }
        });

        const result = await client.testConnection();

        expect(result).toBe(true);
      });

      it('should return false on connection failure', async () => {
        mockAxiosInstance.get.mockRejectedValue(new Error('Connection failed'));

        const result = await client.testConnection();

        expect(result).toBe(false);
      });
    });
  });

  describe('Error Handling', () => {
    it('should handle API errors in relationship creation', async () => {
      mockAxiosInstance.post.mockRejectedValue(
        new Error('API Error')
      );

      await expect(
        client.createAdvancedRelationship('bux123', 'bux124', 'Ref', [])
      ).rejects.toThrow();
    });

    it('should handle errors in junction table creation', async () => {
      mockAxiosInstance.post.mockRejectedValue(
        new Error('Cannot create table')
      );

      await expect(
        client.createJunctionTable('JunctionTable', 'bux123', 'bux124', 'Ref1', 'Ref2')
      ).rejects.toThrow();
    });

    it('should handle errors in relationship details retrieval', async () => {
      mockAxiosInstance.get.mockRejectedValue(
        new Error('API Error')
      );

      await expect(
        client.getRelationshipDetails('bux124')
      ).rejects.toThrow();
    });
  });

});
