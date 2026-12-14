import { readableFileName, READABLE_FORMATS } from './extraction'

describe('the files an upload accepts', () => {
  it('accepts every format a reader exists for, an Excel 97-2003 workbook included', () => {
    for (const name of [
      'invoice.pdf',
      'card.JPG',
      'card.jpeg',
      'scan.png',
      'scan.webp',
      'scan.avif',
      'book.xlsx',
      'Corn_Fritters.xls',
      'recipe.doc',
      'recipe.docx',
      'sales.csv',
      'sales.json',
    ])
      expect(readableFileName(name)).toBe(true)
  })

  it('refuses a file no reader exists for, and one without an extension', () => {
    for (const name of ['notes.txt', 'book.xlsm', 'menu.pages', 'xls', 'archive.xls.zip'])
      expect(readableFileName(name)).toBe(false)
  })

  it('names the formats it accepts in the refusal', () => {
    expect(READABLE_FORMATS).toEqual([
      'PDF',
      'JPG',
      'PNG',
      'WEBP',
      'AVIF',
      'XLSX',
      'XLS',
      'DOCX',
      'DOC',
      'CSV',
      'JSON',
    ])
  })
})
