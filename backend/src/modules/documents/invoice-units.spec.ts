import { invoiceUnit } from './invoice-units'

describe('the units an invoice prints', () => {
  it('read the letters a distributor prints as the unit they stand for', () => {
    expect(invoiceUnit('CS')).toBe('case')
    expect(invoiceUnit('CT')).toBe('count')
    expect(invoiceUnit('BX')).toBe('box')
    expect(invoiceUnit('PK')).toBe('pack')
  })

  it('read lower case, spacing and the full words the same way', () => {
    for (const [written, read] of [
      ['cs', 'case'],
      ['ct', 'count'],
      ['bx', 'box'],
      ['pk', 'pack'],
      [' Cs ', 'case'],
      ['Case', 'case'],
      ['COUNT', 'count'],
      ['box', 'box'],
      ['Pack', 'pack'],
    ]) {
      expect(invoiceUnit(written)).toBe(read)
    }
  })

  it('do not read a bare c as anything', () => {
    expect(invoiceUnit('c')).toBeNull()
    expect(invoiceUnit('C')).toBeNull()
  })

  it('do not guess a plural or a unit the table does not list', () => {
    for (const written of ['cases', 'boxes', 'packs', 'kg', 'each', '']) {
      expect(invoiceUnit(written)).toBeNull()
    }
  })
})
