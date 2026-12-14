import { duplicateColumns } from './duplicate'

const adapterError = (constraint: object, modelName = 'Organization') => ({
  code: 'P2002',
  meta: { driverAdapterError: { cause: { constraint } }, modelName },
})

describe('duplicateColumns', () => {
  it('reads the columns the driver adapter names', () => {
    expect(duplicateColumns(adapterError({ fields: ['"slug"'] }))).toEqual(['slug'])
  })

  it('reads the columns from the index name when only the index is named (Prisma 7.10)', () => {
    expect(duplicateColumns(adapterError({ index: 'Organization_slug_key' }))).toEqual(['slug'])
    expect(
      duplicateColumns(adapterError({ index: 'Vendor_organizationId_name_key' }, 'Vendor')),
    ).toEqual(['name'])
  })

  it('ignores an index that is not a unique key of the model', () => {
    expect(duplicateColumns(adapterError({ index: 'custom_unique' }))).toEqual([])
    expect(duplicateColumns(adapterError({ index: 'User_email_key' }))).toEqual([])
  })

  it('is null for an error that is not a duplicate', () => {
    expect(duplicateColumns({ code: 'P2025' })).toBeNull()
  })
})
