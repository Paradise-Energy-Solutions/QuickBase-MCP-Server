import { createRelationshipHandlers } from '../src/tools/relationshipHandlers';

describe('relationship handlers', () => {
  const client = {
    createRelationship: jest.fn(),
    createAdvancedRelationship: jest.fn(),
    createLookupField: jest.fn(),
    validateRelationship: jest.fn()
  };
  const getClient = jest.fn((_appId: string) => client as any);
  const parseArgs = (_name: string, schema: { parse: (i: unknown) => any }, args: unknown) => schema.parse(args);
  const handlers = createRelationshipHandlers(getClient, parseArgs as any);

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('should pass the foreign key label and lookup ids to the client, parent first, and name them in the reply', async () => {
    client.createRelationship.mockResolvedValue({ id: 10, lookupFields: [{ id: 11 }, { id: 12 }] });

    const reply = await handlers.quickbase_create_relationship({
      appId: 'bux1', confirm: true, parentTableId: 'bparent', childTableId: 'bchild',
      foreignKeyFieldLabel: 'Company', lookupFieldIds: [4, 5]
    });

    expect(getClient).toHaveBeenCalledWith('bux1');
    expect(client.createRelationship).toHaveBeenCalledWith('bparent', 'bchild', {
      foreignKeyFieldLabel: 'Company',
      lookupFieldIds: [4, 5]
    });
    expect(reply).toBe(
      'Relationship created between bparent and bchild. New foreign key field ID: 10 and lookup field ID(s): 11, 12'
    );
  });

  it('should omit the lookup note from the create reply when no lookups were created', async () => {
    client.createRelationship.mockResolvedValue({ id: 10 });

    const reply = await handlers.quickbase_create_relationship({
      appId: 'bux1', confirm: true, parentTableId: 'bparent', childTableId: 'bchild'
    });

    expect(reply).toBe('Relationship created between bparent and bchild. New foreign key field ID: 10');
  });

  it('should keep parent and child in order when validating', async () => {
    client.validateRelationship.mockResolvedValue({ isValid: true, issues: [], orphanedRecords: 0 });

    const reply = await handlers.quickbase_validate_relationship({
      appId: 'bux1', parentTableId: 'bparent', childTableId: 'bchild', foreignKeyFieldId: 10
    });

    expect(client.validateRelationship).toHaveBeenCalledWith('bparent', 'bchild', 10);
    expect(JSON.parse(reply)).toEqual({ isValid: true, issues: [], orphanedRecords: 0 });
  });

  it('should pass parent, child, label and lookups to createAdvancedRelationship in order', async () => {
    client.createAdvancedRelationship.mockResolvedValue({ referenceFieldId: 10, lookupFieldIds: [11] });
    const lookupFields = [{ parentFieldId: 4, childFieldLabel: 'Name' }];

    const reply = await handlers.quickbase_create_advanced_relationship({
      appId: 'bux1', confirm: true, parentTableId: 'bparent', childTableId: 'bchild',
      referenceFieldLabel: 'Company', lookupFields
    });

    expect(client.createAdvancedRelationship).toHaveBeenCalledWith('bparent', 'bchild', 'Company', lookupFields);
    expect(JSON.parse(reply)).toEqual({ referenceFieldId: 10, lookupFieldIds: [11] });
  });

  const validArgs = {
    quickbase_create_relationship: {
      appId: 'bux1', confirm: true, parentTableId: 'bparent', childTableId: 'bchild'
    },
    quickbase_create_advanced_relationship: {
      appId: 'bux1', confirm: true, parentTableId: 'bparent', childTableId: 'bchild', referenceFieldLabel: 'Company'
    },
    quickbase_create_lookup_field: {
      appId: 'bux1', confirm: true, childTableId: 'bchild', parentTableId: 'bparent',
      referenceFieldId: 10, parentFieldId: 4, lookupFieldLabel: 'Company Name'
    }
  };
  const expectRefused = async (tool: string, args: unknown, message: RegExp) => {
    await expect(handlers[tool](args)).rejects.toThrow(message);
    Object.values(client).forEach(method => expect(method).not.toHaveBeenCalled());
  };

  describe.each(Object.entries(validArgs))('%s', (tool, args) => {
    it.each([
      ['false', false],
      ['the string "true"', 'true'],
      ['missing', undefined]
    ])('should refuse confirm %s without calling the client', async (_name, confirm) => {
      await expectRefused(tool, { ...args, confirm }, /confirm/);
    });
  });

  it('should refuse foreignKeyFieldId on create without calling the client', async () => {
    await expectRefused(
      'quickbase_create_relationship',
      { ...validArgs.quickbase_create_relationship, foreignKeyFieldId: 6 },
      /foreignKeyFieldId is not supported/
    );
  });

  it('should refuse a validate call with no foreign key field id without calling the client', async () => {
    await expectRefused(
      'quickbase_validate_relationship',
      { appId: 'bux1', parentTableId: 'bparent', childTableId: 'bchild' },
      /foreignKeyFieldId/
    );
  });

  it.each([
    ['an empty', ''],
    ['a whitespace-only', '  \t ']
  ])('should refuse %s lookupFieldLabel without calling the client', async (_name, lookupFieldLabel) => {
    await expectRefused(
      'quickbase_create_lookup_field',
      { ...validArgs.quickbase_create_lookup_field, lookupFieldLabel },
      /lookupFieldLabel must not be blank/
    );
  });

  it('should pass child, parent, field ids and label to createLookupField and name the new id', async () => {
    client.createLookupField.mockResolvedValue(12);

    const reply = await handlers.quickbase_create_lookup_field({
      appId: 'bux1', confirm: true, childTableId: 'bchild', parentTableId: 'bparent',
      referenceFieldId: 10, parentFieldId: 4, lookupFieldLabel: 'Company Name'
    });

    expect(client.createLookupField).toHaveBeenCalledWith('bchild', 'bparent', 10, 4, 'Company Name');
    expect(reply).toBe('Lookup field created with ID: 12');
  });
});
