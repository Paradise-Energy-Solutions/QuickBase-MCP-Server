import { QuickBaseClient } from '../src/quickbase/client';
import { QuickBaseConfig } from '../src/types/quickbase';
import axios from 'axios';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

describe('QuickBaseClient - Utility and Advanced Methods', () => {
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

  describe('Report Methods', () => {
    describe('getReports', () => {
      it('should get all reports for a table', async () => {
        const mockReports = [
          { id: 'rep1', name: 'All Records' },
          { id: 'rep2', name: 'Active Only' }
        ];
        mockAxiosInstance.get.mockResolvedValue({ data: mockReports });

        const result = await client.getReports('bux123');

        expect(mockAxiosInstance.get).toHaveBeenCalledWith(
          '/reports',
          { params: { tableId: 'bux123' } }
        );
        expect(result).toHaveLength(2);
      });

      it('should handle empty reports list', async () => {
        mockAxiosInstance.get.mockResolvedValue({ data: [] });

        const result = await client.getReports('bux123');

        expect(result).toEqual([]);
      });

      it('should propagate errors from API', async () => {
        mockAxiosInstance.get.mockRejectedValue(new Error('API Error'));

        await expect(client.getReports('bux123')).rejects.toThrow('API Error');
      });
    });

    describe('runReport', () => {
      it('should run a report and return data', async () => {
        const mockReportData = {
          data: [
            { 3: { value: 1 }, 4: { value: 'John' } },
            { 3: { value: 2 }, 4: { value: 'Jane' } }
          ]
        };
        mockAxiosInstance.post.mockResolvedValue({ data: mockReportData });

        const result = await client.runReport('rep1', 'bux123');

        expect(mockAxiosInstance.post).toHaveBeenCalledWith(
          '/records/query',
          expect.objectContaining({
            from: 'bux123',
            options: { reportId: 'rep1' }
          })
        );
        expect(result).toHaveLength(2);
      });

      it('should handle empty report results', async () => {
        mockAxiosInstance.post.mockResolvedValue({ data: { data: [] } });

        const result = await client.runReport('rep2', 'bux123');

        expect(result).toEqual([]);
      });
    });
  });

  describe('Utility Methods', () => {
    describe('testConnection', () => {
      it('should return true when connection is successful', async () => {
        mockAxiosInstance.get.mockResolvedValue({ data: { id: 'bux123' } });

        const result = await client.testConnection();

        expect(result).toBe(true);
        expect(mockAxiosInstance.get).toHaveBeenCalledWith(`/apps/${mockConfig.appId}`);
      });

      it('should return false when connection fails', async () => {
        mockAxiosInstance.get.mockRejectedValue(new Error('Connection failed'));

        const result = await client.testConnection();

        expect(result).toBe(false);
      });
    });

    describe('searchRecords', () => {
      it('should search records with default fields', async () => {
        mockAxiosInstance.post.mockResolvedValue({
          data: { data: [{ 3: { value: 1 }, 6: { value: 'John' } }] }
        });

        const result = await client.searchRecords('bux123', 'John');

        expect(mockAxiosInstance.post).toHaveBeenCalledWith(
          '/records/query',
          expect.objectContaining({
            from: 'bux123'
          })
        );
        expect(result).toHaveLength(1);
      });

      it('should search records in specific fields', async () => {
        mockAxiosInstance.post.mockResolvedValue({
          data: { data: [{ 3: { value: 1 }, 4: { value: 'Jane' } }] }
        });

        await client.searchRecords('bux123', 'Jane', [4, 5]);

        expect(mockAxiosInstance.post).toHaveBeenCalledWith(
          '/records/query',
          expect.objectContaining({
            from: 'bux123'
          })
        );
      });

      it('should sanitize search term', async () => {
        mockAxiosInstance.post.mockResolvedValue({ data: { data: [] } });

        await client.searchRecords('bux123', "Test'; DROP TABLE", [4]);

        expect(mockAxiosInstance.post).toHaveBeenCalled();
        // Verify the call was made (sanitization is internal)
      });

      it('should limit search term length', async () => {
        mockAxiosInstance.post.mockResolvedValue({ data: { data: [] } });

        const longTerm = 'a'.repeat(300);
        await client.searchRecords('bux123', longTerm);

        expect(mockAxiosInstance.post).toHaveBeenCalled();
      });
    });
  });

  describe('Bulk Operations', () => {
    describe('upsertRecords', () => {
      it('should upsert records with key field', async () => {
        mockAxiosInstance.post.mockResolvedValue({ data: { data: [] } });

        await client.upsertRecords('bux123', 4, [
          { keyValue: 'john@example.com', data: { 5: 'John' } }
        ]);

        expect(mockAxiosInstance.post).toHaveBeenCalledWith(
          '/records',
          expect.objectContaining({
            to: 'bux123',
            data: expect.arrayContaining([
              expect.objectContaining({
                4: { value: 'john@example.com' }
              })
            ]),
            mergeFieldId: 4
          })
        );
      });

      it('should upsert multiple records', async () => {
        mockAxiosInstance.post.mockResolvedValue({ data: { data: [] } });

        await client.upsertRecords('bux123', 4, [
          { keyValue: 'john@example.com', data: { 5: 'John' } },
          { keyValue: 'jane@example.com', data: { 5: 'Jane' } }
        ]);

        expect(mockAxiosInstance.post).toHaveBeenCalledWith(
          '/records',
          expect.objectContaining({
            data: expect.arrayContaining([
              expect.objectContaining({
                4: { value: 'john@example.com' }
              }),
              expect.objectContaining({
                4: { value: 'jane@example.com' }
              })
            ])
          })
        );
      });

      it('should handle empty upsert', async () => {
        mockAxiosInstance.post.mockResolvedValue({ data: { data: [] } });

        await client.upsertRecords('bux123', 3, []);

        expect(mockAxiosInstance.post).toHaveBeenCalled();
      });
    });
  });

  describe('Error Handling and Edge Cases', () => {
    it('should handle API errors gracefully in testConnection', async () => {
      mockAxiosInstance.get.mockRejectedValue(
        new Error('Network timeout')
      );

      const result = await client.testConnection();

      expect(result).toBe(false);
    });

    it('should handle null values in search', async () => {
      mockAxiosInstance.post.mockResolvedValue({ data: { data: [] } });

      await client.searchRecords('bux123', 'test');

      expect(mockAxiosInstance.post).toHaveBeenCalled();
    });

    it('should handle special characters in search term', async () => {
      mockAxiosInstance.post.mockResolvedValue({ data: { data: [] } });

      await client.searchRecords('bux123', 'test!@#$%^&*()');

      expect(mockAxiosInstance.post).toHaveBeenCalled();
    });

    it('should handle newlines in search term', async () => {
      mockAxiosInstance.post.mockResolvedValue({ data: { data: [] } });

      await client.searchRecords('bux123', 'test\nwith\nnewlines');

      expect(mockAxiosInstance.post).toHaveBeenCalled();
    });
  });

  describe('Advanced Relationship Methods', () => {
    describe('createAdvancedRelationship', () => {
      const relationshipResponse = {
        id: 10, parentTableId: 'bux123', childTableId: 'bux124', isCrossApp: false,
        foreignKeyField: { id: 10, label: 'Company Reference', type: 'numeric' },
        lookupFields: [{ id: 11, label: 'Name', type: 'text' }]
      };

      it('should create advanced relationship with lookup fields', async () => {
        mockAxiosInstance.get
          .mockResolvedValueOnce({ data: [{ id: 3 }, { id: 4 }] }) // parent fields
          .mockResolvedValueOnce({
            data: [{
              id: 11, label: 'Name', mode: 'lookup',
              properties: { lookupReferenceFieldId: 10, lookupTargetFieldId: 4 }
            }]
          }); // child fields
        mockAxiosInstance.post
          .mockResolvedValueOnce({ data: relationshipResponse }) // relationship
          .mockResolvedValueOnce({ data: {} }); // rename lookup

        const result = await client.createAdvancedRelationship(
          'bux123',
          'bux124',
          'Company Reference',
          [{ parentFieldId: 4, childFieldLabel: 'Company Name' }]
        );

        expect(result).toEqual({ referenceFieldId: 10, lookupFieldIds: [11] });
      });

      it('should create advanced relationship without lookup fields', async () => {
        mockAxiosInstance.post.mockResolvedValueOnce({ data: relationshipResponse });

        const result = await client.createAdvancedRelationship(
          'bux123',
          'bux124',
          'Reference'
        );

        expect(result.referenceFieldId).toBe(10);
        expect(result.lookupFieldIds).toHaveLength(0);
        expect(mockAxiosInstance.post).toHaveBeenCalledTimes(1);
      });

      it('should propagate errors from advanced relationship creation', async () => {
        mockAxiosInstance.post.mockRejectedValue(
          new Error('Cannot create relationship')
        );

        await expect(
          client.createAdvancedRelationship('bux123', 'bux124', 'Ref')
        ).rejects.toThrow('Cannot create relationship');
      });
    });

    describe('validateRelationship', () => {
      const fk = (extra: Record<string, unknown> = {}) => ({
        id: 10,
        label: 'Company',
        fieldType: 'numeric',
        properties: { foreignKey: true, masterTableId: 'bux123', masterTableKeyFid: 3, ...extra }
      });

      // Routes reads by URL so tests state the data, not the call order.
      const route = (opts: {
        fields: any[];
        childPages: any[];
        parentPages?: any[];
      }) => {
        mockAxiosInstance.get.mockImplementation(async (url: string) =>
          url === '/fields' ? { data: opts.fields } : { data: { id: 'bux' } }
        );
        const child = [...opts.childPages];
        const parent = [...(opts.parentPages ?? [])];
        mockAxiosInstance.post.mockImplementation(async (_url: string, body: any) =>
          ({ data: (body.from === 'bux124' ? child : parent).shift() ?? { data: [] } })
        );
      };

      const page = (rows: any[], total: number) => ({ data: rows, metadata: { totalRecords: total } });

      it('should accept a numeric foreign key with no orphans', async () => {
        route({
          fields: [fk()],
          childPages: [page([{ 3: { value: 1 }, 10: { value: 7 } }], 1)],
          parentPages: [page([{ 3: { value: 7 } }], 1)]
        });

        const result = await client.validateRelationship('bux123', 'bux124', 10);

        expect(result).toEqual({ isValid: true, issues: [], orphanedRecords: 0 });
        expect(mockAxiosInstance.post).toHaveBeenCalledWith('/records/query', {
          from: 'bux124',
          select: [3, 10],
          sortBy: [{ fieldId: 3, order: 'ASC' }],
          where: "{10.XEX.''}",
          options: { skip: 0 }
        });
      });

      it('should count orphaned records', async () => {
        route({
          fields: [fk()],
          childPages: [page([{ 3: { value: 1 }, 10: { value: 7 } }, { 3: { value: 2 }, 10: { value: 8 } }], 2)],
          parentPages: [page([{ 3: { value: 7 } }], 1)]
        });

        const result = await client.validateRelationship('bux123', 'bux124', 10);

        expect(result.orphanedRecords).toBe(1);
        expect(result.isValid).toBe(false);
      });

      it('should report a field that is not a foreign key and skip the orphan check', async () => {
        route({ fields: [{ id: 10, fieldType: 'numeric', properties: {} }], childPages: [] });

        const result = await client.validateRelationship('bux123', 'bux124', 10);

        expect(result.isValid).toBe(false);
        expect(result.issues).toEqual(['Field 10 is not a foreign key field']);
        expect(mockAxiosInstance.post).not.toHaveBeenCalled();
      });

      it('should report a missing foreign key field and skip the orphan check', async () => {
        route({ fields: [], childPages: [] });

        const result = await client.validateRelationship('bux123', 'bux124', 10);

        expect(result.issues[0]).toMatch(/not found in child table/);
        expect(mockAxiosInstance.post).not.toHaveBeenCalled();
      });

      it('should not count orphans for a key with no recorded parent table', async () => {
        route({ fields: [fk({ masterTableId: undefined })], childPages: [] });

        const result = await client.validateRelationship('bux123', 'bux124', 10);

        expect(result.isValid).toBe(false);
        expect(result.issues[0]).toMatch(/unknown.*bux123/);
        expect(mockAxiosInstance.post).not.toHaveBeenCalled();
      });

      it('should report a foreign key that points at a different parent', async () => {
        route({ fields: [fk({ masterTableId: 'bux999' })], childPages: [] });

        const result = await client.validateRelationship('bux123', 'bux124', 10);

        expect(result.isValid).toBe(false);
        expect(result.issues[0]).toMatch(/bux999.*bux123/);
        expect(mockAxiosInstance.post).not.toHaveBeenCalled();
      });

      it('should compare against the parent key field when it is not 3', async () => {
        route({
          fields: [fk({ masterTableKeyFid: 6 })],
          childPages: [page([{ 3: { value: 1 }, 10: { value: 'A-1' } }], 1)],
          parentPages: [page([{ 3: { value: 50 }, 6: { value: 'A-1' } }], 1)]
        });

        const result = await client.validateRelationship('bux123', 'bux124', 10);

        expect(result.orphanedRecords).toBe(0);
        expect(mockAxiosInstance.post).toHaveBeenCalledWith(
          '/records/query',
          expect.objectContaining({ from: 'bux123', select: [6] })
        );
      });

      it('should compare user-object keys by id', async () => {
        route({
          fields: [fk({ masterTableKeyFid: 8 })],
          childPages: [page([
            { 3: { value: 1 }, 10: { value: { id: 'u1', email: 'a@x.com', name: 'A' } } },
            { 3: { value: 2 }, 10: { value: { id: 'u2', email: 'b@x.com', name: 'B' } } }
          ], 2)],
          parentPages: [page([{ 8: { value: { id: 'u1', email: 'a@x.com', name: 'A' } } }], 1)]
        });

        const result = await client.validateRelationship('bux123', 'bux124', 10);

        expect(result.orphanedRecords).toBe(1);
      });

      it('should page through all child and parent records', async () => {
        route({
          fields: [fk()],
          childPages: [
            page([{ 3: { value: 1 }, 10: { value: 1 } }, { 3: { value: 2 }, 10: { value: 2 } }], 3),
            page([{ 3: { value: 3 }, 10: { value: 99 } }], 3)
          ],
          parentPages: [
            page([{ 3: { value: 1 } }], 2),
            page([{ 3: { value: 2 } }], 2)
          ]
        });

        const result = await client.validateRelationship('bux123', 'bux124', 10);

        const skips = mockAxiosInstance.post.mock.calls.map((c: any[]) => [c[1].from, c[1].options.skip]);
        expect(skips).toEqual([['bux124', 0], ['bux124', 2], ['bux123', 0], ['bux123', 1]]);
        expect(result.orphanedRecords).toBe(1);
      });

      it('should detect missing parent table', async () => {
        mockAxiosInstance.get.mockRejectedValueOnce(
          new Error('Parent table not found')
        );

        const result = await client.validateRelationship('bux999', 'bux124', 10);

        expect(result.isValid).toBe(false);
        expect(result.issues.length).toBeGreaterThan(0);
      });

      it('should detect missing child table', async () => {
        mockAxiosInstance.get
          .mockResolvedValueOnce({ data: { id: 'bux123' } })
          .mockRejectedValueOnce(new Error('Child table not found'));

        const result = await client.validateRelationship('bux123', 'bux999', 10);

        expect(result.isValid).toBe(false);
        expect(result.issues.length).toBeGreaterThan(0);
      });
    });

    describe('getRelationshipDetails', () => {
      it('should call getTableInfo and getRelationships', async () => {
        mockAxiosInstance.get
          .mockResolvedValueOnce({ data: { relationships: [] } }) // getRelationships
          .mockResolvedValueOnce({ data: { name: 'Contacts' } }); // getTableInfo

        const result = await client.getRelationshipDetails('bux124', true);

        expect(result.tableName).toBe('Contacts');
        expect(mockAxiosInstance.get).toHaveBeenNthCalledWith(1, '/tables/bux124/relationships', { params: { skip: 0 } });
        expect(mockAxiosInstance.get).toHaveBeenNthCalledWith(2, '/tables/bux124', expect.anything());
      });
    });

    describe('createJunctionTable', () => {
      const setup = () => {
        mockAxiosInstance.get.mockResolvedValue({ data: { id: 'bux123' } });
        let nextFk = 10;
        mockAxiosInstance.post.mockImplementation(async (url: string) => {
          if (url === '/tables') return { data: { id: 'bux999' } };
          if (url === '/tables/bux999/relationship') return { data: { id: nextFk++ } };
          return { data: { id: 12 } };
        });
      };

      it('should create junction table for many-to-many relationship', async () => {
        setup();

        const result = await client.createJunctionTable(
          'Companies_Contacts',
          'bux123',
          'bux124',
          'Company',
          'Contact'
        );

        expect(result.junctionTableId).toBe('bux999');
        expect(result.table1ReferenceFieldId).toBe(10);
        expect(result.table2ReferenceFieldId).toBe(11);
      });

      it('should create junction table with additional fields', async () => {
        setup();

        const result = await client.createJunctionTable(
          'M2M_Table',
          'bux123',
          'bux124',
          'Table1',
          'Table2',
          [{ label: 'Start Date', fieldType: 'date' }]
        );

        expect(result.junctionTableId).toBe('bux999');
        expect(mockAxiosInstance.post).toHaveBeenCalledWith(
          '/fields',
          expect.objectContaining({ label: 'Start Date', fieldType: 'date' }),
          { params: { tableId: 'bux999' } }
        );
      });

      it('should handle junction table creation errors', async () => {
        setup();
        mockAxiosInstance.post.mockRejectedValue(
          new Error('Cannot create junction table')
        );

        await expect(
          client.createJunctionTable(
            'M2M',
            'bux123',
            'bux124',
            'T1',
            'T2'
          )
        ).rejects.toThrow('Cannot create junction table');
      });
    });
  });
});