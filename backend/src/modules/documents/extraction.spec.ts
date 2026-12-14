import JSZip from 'jszip'
import { Workbook } from 'exceljs'
import sharp from 'sharp'
import { pdfOf } from '../../../test/pdf-fixture'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  ClaudeExtractor,
  ExtractionRefused,
  GeminiExtractor,
  PROMPT_VERSION,
  StubExtractor,
  docxToText,
  parseInvoiceTable,
  parseInvoiceTables,
  parseSalesTables,
  prepareInput,
  pricedPer,
  sourceOf,
  textChunks,
  textFor,
  utf16Text,
  type ExtractInput,
} from './extraction'
import { pdfPhotos, type Run } from './pdf-photos'
import { withUnitCodes } from './payload.schema'

const workbook = async (sheets: Record<string, unknown[][]>): Promise<Buffer> => {
  const wb = new Workbook()
  for (const [name, rows] of Object.entries(sheets)) wb.addWorksheet(name).addRows(rows)
  return Buffer.from(await wb.xlsx.writeBuffer())
}

const docx = async (paragraphs: string[]): Promise<Buffer> => {
  const body = paragraphs.map((p) => `<w:p><w:r><w:t>${p}</w:t></w:r></w:p>`).join('')
  const zip = new JSZip()
  zip.file(
    'word/document.xml',
    `<?xml version="1.0"?><w:document xmlns:w="x"><w:body>${body}</w:body></w:document>`,
  )
  return zip.generateAsync({ type: 'nodebuffer' })
}

const WORD = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
const SHEET = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

const input = (over: Partial<ExtractInput>): ExtractInput => ({
  type: 'invoice',
  fileName: 'file.bin',
  mimeType: 'application/octet-stream',
  buffer: Buffer.from(''),
  ...over,
})

describe('parseSalesTables', () => {
  it('reads a CSV with a header row, mapping columns by name', async () => {
    const csv = 'Menu Item,Quantity,Unit Price\nBurger,3,9.50\nFries,5,4\n'
    const [payload] = await parseSalesTables(
      input({
        type: 'sales',
        fileName: 'sales.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from(csv),
      }),
    )
    expect(payload).toEqual({
      kind: 'sales',
      items: [
        { menuItemName: 'Burger', quantity: 3, unitPrice: 9.5 },
        { menuItemName: 'Fries', quantity: 5, unitPrice: 4 },
      ],
    })
  })

  it('reads the day of the sales from a date column, one report per day', async () => {
    const csv =
      'Date,Menu Item,Quantity,Unit Price\n2026-09-27,Burger,3,9.50\n2026-09-28,Fries,5,4\n2026-09-27,Soup,1,6\n'
    const payloads = await parseSalesTables(
      input({
        type: 'sales',
        fileName: 'sales.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from(csv),
      }),
    )
    expect(payloads).toEqual([
      {
        kind: 'sales',
        date: '2026-09-27',
        items: [
          { menuItemName: 'Burger', quantity: 3, unitPrice: 9.5 },
          { menuItemName: 'Soup', quantity: 1, unitPrice: 6 },
        ],
      },
      {
        kind: 'sales',
        date: '2026-09-28',
        items: [{ menuItemName: 'Fries', quantity: 5, unitPrice: 4 }],
      },
    ])
  })

  it('reads a date a spreadsheet stores as a date', async () => {
    const buffer = await workbook({
      Sales: [
        ['Sale Date', 'Menu Item', 'Quantity', 'Unit Price'],
        [new Date(Date.UTC(2026, 8, 27)), 'Burger', 3, 9.5],
      ],
    })
    const [payload] = await parseSalesTables(
      input({ type: 'sales', fileName: 's.xlsx', mimeType: SHEET, buffer }),
    )
    expect(payload).toMatchObject({ date: '2026-09-27' })
  })

  it('reads a decimal comma as a decimal and a thousands comma as thousands', async () => {
    const csv =
      'Menu Item;Quantity;Unit Price\nBurger;3;"12,50"\nSteak;1;"1.234,5"\nWine;2;"1,250"\nSoup;1;7.25\n'
    const [payload] = await parseSalesTables(
      input({
        type: 'sales',
        fileName: 'sales.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from(csv.replace(/;/g, ',')),
      }),
    )
    expect(payload.items.map((i) => i.unitPrice)).toEqual([12.5, 1234.5, 1250, 7.25])
  })

  it('an invoice table may state the vendor, the number and the date on its rows, one paper after another', async () => {
    const csv =
      'Supplier,Invoice #,Invoice Date,Item,SKU,Qty,UOM,Unit Price\n' +
      'River Grains,RG-1,12/01/2026,ARBORIO 5KG,RG-5,10,kg,4\n' +
      ',,,POLENTA 1KG,RG-9,3,kg,2\n' +
      'River Grains,RG-2,12/03/2026,ARBORIO 5KG,RG-5,5,kg,4\n'
    const read = await parseInvoiceTables(
      input({
        type: 'invoice',
        fileName: 'export.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from(csv),
      }),
    )
    expect(
      read.map((p) => [p.vendorName, p.number, p.invoiceDate, p.items.map((l) => l.rawName)]),
    ).toEqual([
      ['River Grains', 'RG-1', '2026-12-01', ['ARBORIO 5KG', 'POLENTA 1KG']],
      ['River Grains', 'RG-2', '2026-12-03', ['ARBORIO 5KG']],
    ])
  })

  it('reads a price written with its currency, a credit in brackets or with a trailing minus, and a unit after it', async () => {
    const cells = [
      '€12,50',
      '£12.50',
      'USD 12.50',
      '12.50 EUR',
      '(12.50)',
      '12.50-',
      '-12,50',
      '12.5 kg',
      '0,125',
      '1 234,50',
      'n/a',
    ]
    const csv =
      'Item,Quantity,Unit,Unit Price\n' +
      cells.map((c, i) => `Line ${i},1,kg,"${c}"`).join('\n') +
      '\n'
    const payload = await parseInvoiceTable(
      input({
        type: 'invoice',
        fileName: 'inv.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from(csv),
      }),
    )
    expect(payload.items.map((i) => i.unitPrice)).toEqual([
      12.5, 12.5, 12.5, 12.5, -12.5, -12.5, -12.5, 12.5, 0.125, 1234.5, 0,
    ])
  })

  it('reads a quantity below one written with a decimal comma', async () => {
    const csv = 'Item,Quantity,Unit,Unit Price\nSaffron,"0,125",kg,2\nSalt,"0,5",kg,1\n'
    const payload = await parseInvoiceTable(
      input({
        type: 'invoice',
        fileName: 'inv.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from(csv),
      }),
    )
    expect(payload.items.map((i) => i.quantity)).toEqual([0.125, 0.5])
  })

  it('reads a sales date written day first, and takes the order from the rest of the file', async () => {
    const rows = ['03/04/2026', '27/04/2026', '28.04.2026', '29-04-2026']
    const csv =
      'Date,Menu Item,Quantity,Unit Price\n' + rows.map((d) => `"${d}",Soup,1,6`).join('\n') + '\n'
    const days = await parseSalesTables(
      input({ type: 'sales', fileName: 's.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) }),
    )
    expect(days.map((d) => d.date)).toEqual([
      '2026-04-03',
      '2026-04-27',
      '2026-04-28',
      '2026-04-29',
    ])
  })

  it('keeps a month-first file month first', async () => {
    const csv =
      'Date,Menu Item,Quantity,Unit Price\n"03/04/2026",Soup,1,6\n"04/27/2026",Soup,1,6\n"9/27/26",Soup,1,6\n'
    const days = await parseSalesTables(
      input({ type: 'sales', fileName: 's.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) }),
    )
    expect(days.map((d) => d.date)).toEqual(['2026-03-04', '2026-04-27', '2026-09-27'])
  })

  it('reads no sale from a total, tax or tip row at the foot of the report', async () => {
    const csv =
      'Item,Qty,Price\nSoup,2,6\nSubtotal,2,12\nSales Tax 8%,,0.96\nTips,,3\nGRAND TOTAL:,,15.96\nTotal Cereal Bowl,1,4\n'
    const [payload] = await parseSalesTables(
      input({ type: 'sales', fileName: 's.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) }),
    )
    expect(payload.items.map((i) => i.menuItemName)).toEqual(['Soup', 'Total Cereal Bowl'])
  })

  it('finds the header below a title and takes the day of the report from above it', async () => {
    const csv =
      'Golden Fork Downtown\nSales report,30/09/2026\nItem,Qty,Price\nSoup,2,6\nBurger,1,12\n'
    const [payload] = await parseSalesTables(
      input({ type: 'sales', fileName: 's.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) }),
    )
    expect(payload).toEqual({
      kind: 'sales',
      date: '2026-09-30',
      items: [
        { menuItemName: 'Soup', quantity: 2, unitPrice: 6 },
        { menuItemName: 'Burger', quantity: 1, unitPrice: 12 },
      ],
    })
  })

  it('reads the price of one from the line amount when the report prints no unit price', async () => {
    const csv = 'Item,Qty Sold,Net Sales\nSoup,4,24.00\nBurger,3,37.50\nWater,2,0\n'
    const [payload] = await parseSalesTables(
      input({ type: 'sales', fileName: 's.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) }),
    )
    expect(payload.items).toEqual([
      { menuItemName: 'Soup', quantity: 4, unitPrice: 6 },
      { menuItemName: 'Burger', quantity: 3, unitPrice: 12.5 },
      { menuItemName: 'Water', quantity: 2, unitPrice: 0 },
    ])
  })

  it('reads no sale from a category heading or a repeated header', async () => {
    const csv = 'Item,Qty,Price\nSTARTERS,,\nSoup,2,6\nItem,Qty,Price\n'
    const [payload] = await parseSalesTables(
      input({ type: 'sales', fileName: 's.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) }),
    )
    expect(payload.items.map((i) => i.menuItemName)).toEqual(['Soup'])
  })

  it('skips rows without an item name', async () => {
    const csv = 'item,qty,price\nSoup,2,6\n,,\n'
    const [payload] = await parseSalesTables(
      input({ type: 'sales', fileName: 's.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) }),
    )
    expect(payload.items).toHaveLength(1)
  })

  it('reads no portions from a sheet that states only the money taken', async () => {
    const csv = 'Dish,Net Sales\nPasta Marinara,150.00\nCaesar,80.00\n'
    await expect(
      parseSalesTables(
        input({
          type: 'sales',
          fileName: 'net.csv',
          mimeType: 'text/csv',
          buffer: Buffer.from(csv),
        }),
      ),
    ).rejects.toThrow('Could not read net.csv: no quantity column')
  })

  it.each(['Qty', 'Quantity', 'Sold', 'Items sold'])(
    'reads the quantity from a %s column beside the money taken',
    async (column) => {
      const csv = `Dish,${column},Net Sales\nPasta Marinara,10,150.00\n`
      expect(
        await parseSalesTables(
          input({
            type: 'sales',
            fileName: 's.csv',
            mimeType: 'text/csv',
            buffer: Buffer.from(csv),
          }),
        ),
      ).toEqual([
        { kind: 'sales', items: [{ menuItemName: 'Pasta Marinara', quantity: 10, unitPrice: 15 }] },
      ])
    },
  )
})

describe('parseInvoiceTable', () => {
  it('reads a column header written with underscores or dashes like the same words with spaces', async () => {
    const csv =
      'sku,description,qty,uom,unit_price,line-total\n88120,Olive Oil 6/1 GAL,1,CS,142.00,142.00\n'
    const payload = await parseInvoiceTable(
      input({
        type: 'invoice',
        fileName: 'inv.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from(csv),
      }),
    )
    expect(payload.items).toEqual([
      {
        rawName: 'Olive Oil 6/1 GAL',
        sku: '88120',
        quantity: 1,
        unit: 'case',
        unitPrice: 142,
        lineTotal: 142,
      },
    ])
  })

  it('codes the units an invoice prints, so LB and CS read as pound and case', () => {
    const read = withUnitCodes({
      kind: 'invoice',
      items: [
        { rawName: 'Ground Beef', quantity: 2, unit: 'LB', unitPrice: 4 },
        { rawName: 'Lemons', quantity: 1, unit: 'CS', unitPrice: 30 },
      ],
    })
    expect(read.kind === 'invoice' && read.items.map((line) => line.unit)).toEqual(['lb', 'case'])
  })

  it('reads the unit letters a distributor prints as the unit they stand for', async () => {
    const csv =
      'Item,Qty,Unit,Price\nTOMATO ROMA 25 LB,2,CS,31.50\nNapkins,3,ct,4\nGloves,1,BX,9\nLids,2,PK,3\n'
    const payload = await parseInvoiceTable(
      input({
        type: 'invoice',
        fileName: 'inv.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from(csv),
      }),
    )
    expect(payload.items.map((line) => line.unit)).toEqual(['case', 'count', 'box', 'pack'])
  })

  it('reads a CSV invoice, mapping columns by name', async () => {
    const csv = 'Item,Quantity,Unit,Unit Price\nBeef Tenderloin,2,kg,55\nOlive Oil,3,l,12\n'
    const payload = await parseInvoiceTable(
      input({
        type: 'invoice',
        fileName: 'inv.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from(csv),
      }),
    )
    expect(payload.items).toEqual([
      { rawName: 'Beef Tenderloin', quantity: 2, unit: 'kg', unitPrice: 55 },
      { rawName: 'Olive Oil', quantity: 3, unit: 'l', unitPrice: 12 },
    ])
  })

  it('reads the vendor own item code when the sheet prints one, and leaves it off when it does not', async () => {
    const csv =
      'Item,SKU,Quantity,Unit,Unit Price\nBeef Tenderloin,PM-441,2,kg,55\nOlive Oil,,3,l,12\n'
    const payload = await parseInvoiceTable(
      input({
        type: 'invoice',
        fileName: 'inv.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from(csv),
      }),
    )
    expect(payload.items).toEqual([
      { rawName: 'Beef Tenderloin', sku: 'PM-441', quantity: 2, unit: 'kg', unitPrice: 55 },
      { rawName: 'Olive Oil', quantity: 3, unit: 'l', unitPrice: 12 },
    ])
  })

  it('takes the vendor and the number from the rows above the header', async () => {
    const csv = 'Sysco Foods,,,\nInvoice #A-77,,,\nDescription,Qty,Unit,Price\nFlour,5,kg,1.4\n'
    const payload = await parseInvoiceTable(
      input({
        type: 'invoice',
        fileName: 'inv.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from(csv),
      }),
    )
    expect(payload.vendorName).toBe('Sysco Foods')
    expect(payload.number).toBe('A-77')
    expect(payload.items).toHaveLength(1)
  })

  it('reads a label and value preamble: vendor, number and date in separate cells', async () => {
    const csv =
      'Vendor,Dairy Direct\nInvoice,PROBE-1\nDate,2026-09-30\n\nItem,Qty,Unit,Unit price,Total\nUnsalted Butter,2,kg,9.50,19.00\n'
    const payload = await parseInvoiceTable(
      input({
        type: 'invoice',
        fileName: 'inv.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from(csv),
      }),
    )
    expect(payload.vendorName).toBe('Dairy Direct')
    expect(payload.number).toBe('PROBE-1')
    expect(payload.invoiceDate).toBe('2026-09-30')
    expect(payload.items).toHaveLength(1)
  })

  it('reads a label and value written in one cell, and a day-first date', async () => {
    const csv =
      'Supplier: Prime Meats Co.,,,\nInvoice No: 5531,,,\nInvoice date: 30.09.2026,,,\nDescription,Qty,Unit,Price\nFlour,5,kg,1.4\n'
    const payload = await parseInvoiceTable(
      input({
        type: 'invoice',
        fileName: 'inv.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from(csv),
      }),
    )
    expect(payload.vendorName).toBe('Prime Meats Co.')
    expect(payload.number).toBe('5531')
    expect(payload.invoiceDate).toBe('2026-09-30')
  })

  it.each([
    ['Invoice #A-77', 'A-77'],
    ['Invoice VIS-1042', 'VIS-1042'],
    ['Invoice No. 5531', '5531'],
    ['Invoice number: INV/2026-09', 'INV/2026-09'],
  ])('reads the number from "%s" and never takes it for the vendor', async (line, number) => {
    const csv = `Dairy Direct,,,\n${line},,,\nDescription,Qty,Unit,Price\nFlour,5,kg,1.4\n`
    const payload = await parseInvoiceTable(
      input({
        type: 'invoice',
        fileName: 'inv.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from(csv),
      }),
    )
    expect(payload.number).toBe(number)
    expect(payload.vendorName).toBe('Dairy Direct')
  })

  it('copies the total a line states rather than recomputing it', async () => {
    const csv =
      'Item,Quantity,Unit,Unit Price,Total Price\nUnsalted Butter,8,kg,9.5,76\nHeavy Cream,12,l,3.2,36.9\n'
    const payload = await parseInvoiceTable(
      input({
        type: 'invoice',
        fileName: 'inv.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from(csv),
      }),
    )
    expect(payload.items).toEqual([
      { rawName: 'Unsalted Butter', quantity: 8, unit: 'kg', unitPrice: 9.5, lineTotal: 76 },
      { rawName: 'Heavy Cream', quantity: 12, unit: 'l', unitPrice: 3.2, lineTotal: 36.9 },
    ])
  })

  it('leaves a line with no total of its own without one', async () => {
    const csv = 'Item,Quantity,Unit,Unit Price,Amount\nFlour,5,kg,1.4,7\nSugar,2,kg,2,\n'
    const payload = await parseInvoiceTable(
      input({
        type: 'invoice',
        fileName: 'inv.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from(csv),
      }),
    )
    expect(payload.items[0].lineTotal).toBe(7)
    expect(payload.items[1]).not.toHaveProperty('lineTotal')
  })

  it('reads no line from the subtotal, tax and total rows at the foot of the invoice', async () => {
    const csv =
      'Item,Quantity,Unit,Unit Price,Total\nUnsalted Butter,5,kg,9.50,47.50\n,,,,\nSubtotal,,,,47.50\nTax (8%),,,,3.80\nVAT 20%:,,,,9.50\nBalance Due,,,,51.30\nTotal,,,,51.30\n'
    const payload = await parseInvoiceTable(
      input({
        type: 'invoice',
        fileName: 'inv.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from(csv),
      }),
    )
    expect(payload.items).toEqual([
      { rawName: 'Unsalted Butter', quantity: 5, unit: 'kg', unitPrice: 9.5, lineTotal: 47.5 },
    ])
  })

  it('reads the printed total from a row labelled Total, Invoice total or Amount due', async () => {
    const read = async (csv: string) =>
      parseInvoiceTable(
        input({
          type: 'invoice',
          fileName: 'inv.csv',
          mimeType: 'text/csv',
          buffer: Buffer.from(csv),
        }),
      )
    const head = 'Item,Quantity,Unit,Unit Price,Total\nUnsalted Butter,5,kg,9.50,47.50\n'
    expect(await read(`${head}Subtotal,,,,47.50\nTax,,,,3.80\nTotal,,,,51.30\n`)).toMatchObject({
      total: 51.3,
      items: [{ rawName: 'Unsalted Butter' }],
    })
    expect(await read(`${head}Invoice total:,,,,51.30\n`)).toMatchObject({ total: 51.3 })
    expect(await read(`${head},,,Amount due,51.30\n`)).toMatchObject({ total: 51.3 })
    expect(await read(`${head}Subtotal,,,,47.50\n`)).not.toHaveProperty('total')
  })

  it('reads no line from a section heading or a header repeated on the next page', async () => {
    const csv =
      'Item,Quantity,Unit,Unit Price\nDAIRY,,,\nUnsalted Butter,5,kg,9.50\nItem,Quantity,Unit,Unit Price\nMEAT & POULTRY,,,\nBeef Tenderloin,2,kg,38.5\nFree sample,0,,0\n'
    const payload = await parseInvoiceTable(
      input({
        type: 'invoice',
        fileName: 'inv.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from(csv),
      }),
    )
    expect(payload.items.map((i) => i.rawName)).toEqual([
      'Unsalted Butter',
      'Beef Tenderloin',
      'Free sample',
    ])
  })

  it('keeps the unit written beside the quantity when the sheet has no unit column, and a price per unit', async () => {
    const csv =
      'Item,Quantity,Unit Price,Total\nUnsalted Butter,500 g,9.50/kg,4.75\nHeavy Cream 33%,2 l,$3.60 per l,7.20\nCrates,2 case,10,20\nEggs,24,0.25,6\n'
    const payload = await parseInvoiceTable(
      input({
        type: 'invoice',
        fileName: 'inv.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from(csv),
      }),
    )
    expect(payload.items).toEqual([
      { rawName: 'Unsalted Butter', quantity: 500, unit: 'g', unitPrice: 0.0095, lineTotal: 4.75 },
      { rawName: 'Heavy Cream 33%', quantity: 2, unit: 'l', unitPrice: 3.6, lineTotal: 7.2 },
      { rawName: 'Crates', quantity: 2, unit: 'case', unitPrice: 10, lineTotal: 20 },
      { rawName: 'Eggs', quantity: 24, unit: '', unitPrice: 0.25, lineTotal: 6 },
    ])
  })

  it('reads a sheet separated by semicolons or tabs, with a decimal comma', async () => {
    for (const csv of [
      'Item;Qty;Unit;Price\nUnsalted Butter;5;kg;9,50\n',
      'Item\tQty\tUnit\tPrice\nUnsalted Butter\t5\tkg\t9,50\n',
    ]) {
      const payload = await parseInvoiceTable(
        input({
          type: 'invoice',
          fileName: 'inv.csv',
          mimeType: 'text/csv',
          buffer: Buffer.from(csv),
        }),
      )
      expect(payload.items).toEqual([
        { rawName: 'Unsalted Butter', quantity: 5, unit: 'kg', unitPrice: 9.5 },
      ])
    }
  })

  it('reads a CSV saved in the Windows code page or in UTF-16 with its accents intact', async () => {
    const text = 'Item,Qty,Unit,Price\nCrème fraîche,2,l,6.40\nJalapeño,1,kg,4\n'
    const utf16 = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from(text.replace(/,/g, '\t'), 'utf16le'),
    ])
    for (const buffer of [Buffer.from(text, 'latin1'), utf16]) {
      const payload = await parseInvoiceTable(
        input({ type: 'invoice', fileName: 'inv.csv', mimeType: 'text/csv', buffer }),
      )
      expect(payload.items.map((i) => i.rawName)).toEqual(['Crème fraîche', 'Jalapeño'])
    }
  })

  it('reads every invoice in a workbook that keeps one to a sheet', async () => {
    const buffer = await workbook({
      'INV-1': [
        ['Invoice No:', 'A-1'],
        ['Item', 'Qty', 'Unit', 'Price'],
        ['Butter', 5, 'kg', 9.5],
      ],
      Notes: [['delivered before noon']],
      'INV-2': [
        ['Invoice No:', 'A-2'],
        ['Item', 'Qty', 'Unit', 'Price'],
        ['Cream', 2, 'l', 3.6],
      ],
    })
    const results = await new StubExtractor().extract(
      input({ type: 'invoice', fileName: 'week.xlsx', mimeType: SHEET, buffer }),
    )
    expect(results.map((r) => (r.payload as { number?: string }).number)).toEqual(['A-1', 'A-2'])
  })

  it('reads the sales of every sheet in a workbook', async () => {
    const buffer = await workbook({
      Mon: [
        ['Date', 'Item', 'Qty', 'Price'],
        ['2026-09-28', 'Soup', 2, 6],
      ],
      Tue: [
        ['Date', 'Item', 'Qty', 'Price'],
        ['2026-09-29', 'Soup', 3, 6],
      ],
    })
    const payloads = await parseSalesTables(
      input({ type: 'sales', fileName: 'week.xlsx', mimeType: SHEET, buffer }),
    )
    expect(payloads.map((p) => [p.date, p.items.length])).toEqual([
      ['2026-09-28', 1],
      ['2026-09-29', 1],
    ])
  })

  it('keeps a code and a number exactly as the sheet writes them', async () => {
    const csv =
      'Invoice No:,00042\nItem,SKU,Qty,Unit,Price\nUnsalted Butter,00123,5,kg,9.50\nHeavy Cream,1E5,2,l,3.60\nFlour,10-12-2026,1,kg,1.4\n'
    const payload = await parseInvoiceTable(
      input({
        type: 'invoice',
        fileName: 'inv.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from(csv),
      }),
    )
    expect(payload.number).toBe('00042')
    expect(payload.items.map((i) => i.sku)).toEqual(['00123', '1E5', '10-12-2026'])
  })

  it('reads the column names vendors actually print', async () => {
    const read = async (csv: string) =>
      (
        await parseInvoiceTable(
          input({
            type: 'invoice',
            fileName: 'inv.csv',
            mimeType: 'text/csv',
            buffer: Buffer.from(csv),
          }),
        )
      ).items
    expect(
      await read(
        'Item #,Item Description,Qty Ship,Pack/Size,Unit Price,Extended Price\n4471,Unsalted Butter,3,1/36 LB,52.10,156.30\n',
      ),
    ).toEqual([
      {
        rawName: 'Unsalted Butter',
        sku: '4471',
        quantity: 3,
        unit: '',
        unitPrice: 52.1,
        lineTotal: 156.3,
      },
    ])
    expect(await read('Item,Description,Qty,Price\n4471,Unsalted Butter,3,9.5\n')).toEqual([
      { rawName: 'Unsalted Butter', quantity: 3, unit: '', unitPrice: 9.5 },
    ])
    expect(
      await read('Item,SKU,Qty,Unit,Unit Cost,Amount\nUnsalted Butter,DD-1147,5,kg,9.50,47.50\n'),
    ).toEqual([
      {
        rawName: 'Unsalted Butter',
        sku: 'DD-1147',
        quantity: 5,
        unit: 'kg',
        unitPrice: 9.5,
        lineTotal: 47.5,
      },
    ])
    expect(
      await read(
        'Product,Code,Quantity Shipped,UOM,Price,Total\nHeavy Cream,HC-2,4,l,3.60,14.40\n',
      ),
    ).toEqual([
      {
        rawName: 'Heavy Cream',
        sku: 'HC-2',
        quantity: 4,
        unit: 'l',
        unitPrice: 3.6,
        lineTotal: 14.4,
      },
    ])
  })

  it('reads no line rather than guess which column is the quantity', async () => {
    const csv = 'Item,Code,Weight,Price\nUnsalted Butter,DD-1147,5,9.50\n'
    const payload = await parseInvoiceTable(
      input({
        type: 'invoice',
        fileName: 'inv.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from(csv),
      }),
    )
    expect(payload.items).toEqual([])
  })

  it('invents nothing when no header row can be found', async () => {
    const csv = 'just,some,text\nand,more,text\n'
    const payload = await parseInvoiceTable(
      input({
        type: 'invoice',
        fileName: 'inv.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from(csv),
      }),
    )
    expect(payload).toEqual({ kind: 'invoice', items: [] })
  })

  it('marks a fee, deposit or surcharge row as a charge, and leaves a product row without a kind', async () => {
    const csv =
      'Item,Qty,Unit,Price\nFuel Surcharge,1,ea,12\nDelivery fee,1,ea,5\nBottle deposits,6,ea,0.1\nFreight,1,ea,20\nCity levy,1,ea,2\nSURCHARGE - ENERGY,1,ea,3\nHandling,1,ea,4\nUnsalted Butter,2,kg,9.5\n'
    const payload = await parseInvoiceTable(
      input({
        type: 'invoice',
        fileName: 'inv.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from(csv),
      }),
    )
    expect(payload.items.map((line) => line.kind)).toEqual([
      'charge',
      'charge',
      'charge',
      'charge',
      'charge',
      'charge',
      undefined,
      undefined,
    ])
    expect(payload.items[7]).not.toHaveProperty('kind')
  })
})

describe('Word files typed as lists', () => {
  const listed = async (numberingXml: string, body: string) => {
    const zip = new JSZip()
    zip.file(
      'word/document.xml',
      `<?xml version="1.0"?><w:document xmlns:w="x"><w:body>${body}</w:body></w:document>`,
    )
    zip.file(
      'word/numbering.xml',
      `<?xml version="1.0"?><w:numbering xmlns:w="x">${numberingXml}</w:numbering>`,
    )
    return input({
      type: 'recipe',
      fileName: 'r.docx',
      mimeType: WORD,
      buffer: await zip.generateAsync({ type: 'nodebuffer' }),
    })
  }
  const item = (text: string, level = 0) =>
    `<w:p><w:pPr><w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="3"/></w:numPr></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`

  it('writes the numbers Word draws for an automatic list, so "1" + "cup sugar" reads as "1 cup sugar"', async () => {
    const numbering =
      '<w:abstractNum w:abstractNumId="7"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1"/></w:lvl>' +
      '<w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="lowerLetter"/><w:lvlText w:val="%2)"/></w:lvl></w:abstractNum>' +
      '<w:num w:numId="3"><w:abstractNumId w:val="7"/></w:num>'
    const file = await listed(
      numbering,
      `<w:p><w:r><w:t>Syrup</w:t></w:r></w:p>${item('cup sugar')}${item('cup water')}${item('stir', 1)}${item('cups lemon juice')}`,
    )
    expect(await docxToText(file)).toBe(
      'Syrup\n1 cup sugar\n2 cup water\na) stir\n3 cups lemon juice',
    )
  })

  it('starts a new line at a line break typed inside a paragraph, but not at a page break', async () => {
    const file = await listed(
      '',
      '<w:p><w:r><w:t>2 cups flour</w:t><w:br/><w:t>1 tsp salt</w:t><w:br w:type="page"/><w:t> more</w:t></w:r></w:p>',
    )
    expect(await docxToText(file)).toBe('2 cups flour\n1 tsp salt more')
  })

  it('reads a Word file that only holds a picture of the recipe from the picture', async () => {
    const zip = new JSZip()
    zip.file(
      'word/document.xml',
      '<?xml version="1.0"?><w:document xmlns:w="x"><w:body><w:p/></w:body></w:document>',
    )
    zip.file('word/media/image1.png', Buffer.from('small'))
    zip.file('word/media/image2.jpeg', Buffer.from('the larger scan of the recipe card'))
    const file = input({
      type: 'recipe',
      fileName: 'card.docx',
      mimeType: WORD,
      buffer: await zip.generateAsync({ type: 'nodebuffer' }),
    })
    const source = await sourceOf(file, async () => null)
    expect(source).toEqual({
      route: 'image',
      pieces: [
        {
          kind: 'photo',
          mimeType: 'image/jpeg',
          data: Buffer.from('the larger scan of the recipe card'),
        },
      ],
      layer: null,
    })
    const typed = input({
      type: 'recipe',
      fileName: 'r.docx',
      mimeType: WORD,
      buffer: await docx([
        'Soup',
        '2 cups stock and a long line of method that runs on for a while to pass eighty',
      ]),
    })
    expect(await sourceOf(typed, async () => null)).toMatchObject({ route: 'lines', typed: true })
  })
})

describe('docxToText', () => {
  it('returns the paragraphs of a Word document', async () => {
    const buffer = await docx(['Sysco Foods invoice', 'Beef Tenderloin 2 kg 55.00'])
    const text = await docxToText(input({ fileName: 'inv.docx', mimeType: WORD, buffer }))
    expect(text).toBe('Sysco Foods invoice\nBeef Tenderloin 2 kg 55.00')
  })

  it('gives the text a person reads rather than the markup that stores it', async () => {
    const buffer = await docx([
      'Braised Turnip &amp; Mustard Greens',
      '&lt;2 oz&gt; &quot;Hearth&quot; Broth &#8531;',
    ])
    const text = await docxToText(input({ fileName: 'r.docx', mimeType: WORD, buffer }))
    expect(text).toBe('Braised Turnip & Mustard Greens\n<2 oz> "Hearth" Broth \u2153')
  })

  it('reads a table row by row, pairing the lines a cell stacks with the lines beside them', async () => {
    const para = (text: string) => (text ? `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>` : '<w:p/>')
    const cell = (...lines: string[]) => `<w:tc><w:tcPr/>${lines.map(para).join('')}</w:tc>`
    const row = (...cells: string[]) => `<w:tr>${cells.join('')}</w:tr>`
    const table = `<w:tbl><w:tblPr/>${[
      row(cell('Ingredients'), cell('Quantity')),
      row(
        cell('Pancake batter', 'Eggs', 'Whole Milk', 'Salt'),
        cell('', '6ea', '10 cups', 'to taste'),
      ),
      row(cell('Quail Meat, shredded'), cell('1 whole')),
    ].join('')}</w:tbl>`
    const zip = new JSZip()
    zip.file(
      'word/document.xml',
      `<w:document xmlns:w="x"><w:body>${para('Yield (12-quarts)')}${table}${para('Note')}</w:body></w:document>`,
    )
    const buffer = await zip.generateAsync({ type: 'nodebuffer' })
    const text = await docxToText(input({ fileName: 'r.docx', mimeType: WORD, buffer }))
    expect(text).toBe(
      [
        'Yield (12-quarts)',
        'Ingredients | Quantity',
        'Pancake batter',
        'Eggs | 6ea',
        'Whole Milk | 10 cups',
        'Salt | to taste',
        'Quail Meat, shredded | 1 whole',
        'Note',
      ].join('\n'),
    )
  })

  it('reports a file that is not a Word document at all', async () => {
    await expect(
      docxToText(
        input({ fileName: 'broken.docx', mimeType: WORD, buffer: Buffer.from('not a zip') }),
      ),
    ).rejects.toThrow(/Could not read broken\.docx/)
  })

  describe('with tracked changes, hidden and struck-through text', () => {
    const run = (text: string, props = '') =>
      `<w:r>${props ? `<w:rPr>${props}</w:rPr>` : ''}<w:t xml:space="preserve">${text}</w:t></w:r>`
    const deleted = (text: string) =>
      `<w:del w:id="1" w:author="Chef"><w:r><w:delText>${text}</w:delText></w:r></w:del>`
    const inserted = (inner: string) => `<w:ins w:id="2" w:author="Chef">${inner}</w:ins>`
    const p = (...inner: string[]) => `<w:p>${inner.join('')}</w:p>`
    const tc = (...paragraphs: string[]) => `<w:tc><w:tcPr/>${paragraphs.join('')}</w:tc>`
    const tr = (...cells: string[]) => `<w:tr>${cells.join('')}</w:tr>`
    const tbl = (...rows: string[]) => `<w:tbl><w:tblPr/>${rows.join('')}</w:tbl>`
    const read = async (body: string) => {
      const zip = new JSZip()
      zip.file('word/document.xml', `<w:document xmlns:w="x"><w:body>${body}</w:body></w:document>`)
      const buffer = await zip.generateAsync({ type: 'nodebuffer' })
      return docxToText(input({ fileName: 'r.docx', mimeType: WORD, buffer }))
    }

    it('leaves out a deletion and keeps the insertion that replaced it', async () => {
      expect(
        await read(
          p(run('Cream sauce')) +
            p(deleted('2 cups heavy cream'), inserted(run('1 cup whole milk'))) +
            p(run('Salt')),
        ),
      ).toBe('Cream sauce\n1 cup whole milk\nSalt')
    })

    it('leaves out a hidden run, and the line it was the whole of', async () => {
      expect(
        await read(
          p(run('Butter sauce')) +
            p(run('4 oz truffle butter (old version)', '<w:vanish/>')) +
            p(run('Salt')),
        ),
      ).toBe('Butter sauce\nSalt')
    })

    it('leaves out a struck-through run, an inserted one too, and keeps a double strike and a strike switched off', async () => {
      expect(
        await read(
          p(
            run('Shallots '),
            run('3', '<w:strike/>'),
            inserted(run('4', '<w:strike/>')),
            run('2', '<w:dstrike/>'),
            run(' each', '<w:strike w:val="false"/>'),
          ),
        ),
      ).toBe('Shallots 2 each')
    })

    it('gives no line for a paragraph a deletion takes whole', async () => {
      expect(
        await read(
          p(run('Soup')) +
            `<w:p><w:pPr><w:rPr><w:del w:id="5" w:author="Chef"/></w:rPr></w:pPr>${deleted('Garnish with chives')}</w:p>` +
            p(run('Serve hot')),
        ),
      ).toBe('Soup\nServe hot')
    })

    it('keeps the other cells of a row whose cell paragraph was deleted, with no empty fragment', async () => {
      expect(
        await read(
          tbl(
            tr(tc(p(run('Butter'))), tc(p(deleted('3 lb'))), tc(p(run('4.00')))),
            tr(tc(p(run('Flour')), p(deleted('Rye flour'))), tc(p(run('2 kg')))),
          ),
        ),
      ).toBe('Butter | 4.00\nFlour | 2 kg')
    })

    it('gives no line for a table whose only content was deleted', async () => {
      expect(
        await read(
          p(run('Before')) +
            tbl(tr(tc(p(deleted('Old line'))), tc(p(deleted('1 kg'))))) +
            p(run('After')),
        ),
      ).toBe('Before\nAfter')
    })

    it('still reads a recipe table with tracked changes one line per row, cells joined by a bar', async () => {
      expect(
        await read(
          tbl(
            tr(tc(p(run('Ingredient'))), tc(p(run('Quantity')))),
            tr(
              tc(p(deleted('Heavy cream'), inserted(run('Whole milk')))),
              tc(p(deleted('2 cups'), inserted(run('1 cup')))),
            ),
            tr(tc(p(run('Salt'))), tc(p(run('to taste')))),
            tr(
              tc(p(run('Truffle butter (old version)', '<w:vanish/>'))),
              tc(p(run('4 oz', '<w:vanish/>'))),
            ),
          ),
        ),
      ).toBe('Ingredient | Quantity\nWhole milk | 1 cup\nSalt | to taste')
    })
  })
})

describe('textFor', () => {
  it('turns a Word document into the text a model is given', async () => {
    const buffer = await docx(['Northwind Dairy', 'Invoice #W-501'])
    const text = await textFor(input({ fileName: 'inv.docx', mimeType: WORD, buffer }))
    expect(text).toBe('Northwind Dairy\nInvoice #W-501')
  })

  it('turns a spreadsheet into rows rather than the bytes of a zip', async () => {
    const csv = 'Item,Qty\nButter,4\n'
    const text = await textFor(
      input({ fileName: 'inv.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) }),
    )
    expect(text).toBe('Item\tQty\nButter\t4')
  })

  it('gives a merged cell its text once, not once for every column it spans', async () => {
    const wb = new Workbook()
    const sheet = wb.addWorksheet('Breakfast')
    sheet.addRows([
      ['Name of Dish: Chorizo Sausage $5', '', '', 'Allergen code:'],
      ['1', 'Chorizo Sausage', '', '6 oz.'],
    ])
    sheet.mergeCells('A1:C1')
    sheet.mergeCells('B2:C2')
    const buffer = Buffer.from(await wb.xlsx.writeBuffer())
    const text = await textFor(input({ fileName: 'r.xlsx', mimeType: SHEET, buffer }))
    expect(text).toBe(
      'Name of Dish: Chorizo Sausage $5\t\t\tAllergen code:\n1\tChorizo Sausage\t\t6 oz.',
    )
  })

  it('leaves plain text alone', async () => {
    const text = await textFor(
      input({
        fileName: 'note.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('two lines\nhere'),
      }),
    )
    expect(text).toBe('two lines\nhere')
  })
})

describe('StubExtractor', () => {
  const extractor = new StubExtractor()

  it('parses a sales spreadsheet through the same seam', async () => {
    const csv = 'item,qty,price\nTaco,4,3.25\n'
    const [{ payload }] = await extractor.extract(
      input({ type: 'sales', fileName: 's.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) }),
    )
    expect(payload.kind).toBe('sales')
    expect((payload as { items: unknown[] }).items).toHaveLength(1)
  })

  it('reads an invoice spreadsheet instead of standing in for it', async () => {
    const csv = 'Item,Quantity,Unit,Unit Price\nButter,4,kg,9.5\n'
    const [{ payload }] = await extractor.extract(
      input({
        type: 'invoice',
        fileName: 'inv.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from(csv),
      }),
    )
    expect(payload).toEqual({
      kind: 'invoice',
      items: [{ rawName: 'Butter', quantity: 4, unit: 'kg', unitPrice: 9.5 }],
    })
  })

  it('refuses a spreadsheet it cannot open rather than inventing one', async () => {
    await expect(
      extractor.extract(
        input({
          type: 'invoice',
          fileName: 'inv.xlsx',
          mimeType: SHEET,
          buffer: Buffer.from('not a workbook'),
        }),
      ),
    ).rejects.toThrow(/Could not read inv\.xlsx/)
  })

  it('refuses a Word file rather than inventing one, because it has no model to read prose', async () => {
    const buffer = await docx(['Northwind Dairy', 'Unsalted Butter 8 kg at 9.50'])
    await expect(
      extractor.extract(input({ type: 'invoice', fileName: 'inv.docx', mimeType: WORD, buffer })),
    ).rejects.toThrow(/no extraction model is configured/)
  })

  it('still stands in for a PDF, which only a model can read', async () => {
    const [{ payload }] = await extractor.extract(
      input({
        type: 'invoice',
        fileName: 'scan.pdf',
        mimeType: 'application/pdf',
        buffer: Buffer.from('%PDF-1.4'),
      }),
    )
    expect(payload.kind).toBe('invoice')
  })

  it('echoes a JSON body whose kind matches the document type', async () => {
    const body = JSON.stringify({
      kind: 'invoice',
      number: 'INV-9',
      items: [{ rawName: 'Flour', quantity: 2, unit: 'kg', unitPrice: 1.5 }],
    })
    const results = await extractor.extract(
      input({
        type: 'invoice',
        fileName: 'x.json',
        mimeType: 'application/json',
        buffer: Buffer.from(body),
      }),
    )
    expect(results).toHaveLength(1)
    expect(results[0].payload).toMatchObject({ kind: 'invoice', number: 'INV-9' })
  })

  it('splits a JSON array into one result per document', async () => {
    const body = JSON.stringify([
      { kind: 'invoice', number: 'A', items: [] },
      { kind: 'invoice', number: 'B', items: [] },
      { kind: 'menu', name: 'Ignored', price: 1 },
    ])
    const results = await extractor.extract(
      input({
        type: 'invoice',
        fileName: 'batch.json',
        mimeType: 'application/json',
        buffer: Buffer.from(body),
      }),
    )
    expect(results.map((r) => (r.payload as { number?: string }).number)).toEqual(['A', 'B'])
  })

  it('falls back to a canned payload for an opaque file', async () => {
    const [{ payload }] = await extractor.extract(
      input({ type: 'menu', fileName: 'scan.pdf', mimeType: 'application/pdf' }),
    )
    expect(payload.kind).toBe('menu')
  })
})

describe('prepareInput', () => {
  it('names the type from the extension when the browser sent none', async () => {
    const webp = await prepareInput(input({ fileName: 'menu.WEBP', buffer: Buffer.from('x') }))
    expect(webp.mimeType).toBe('image/webp')
    const doc = await prepareInput(
      input({ fileName: 'recipe.doc', mimeType: '', buffer: Buffer.from('x') }),
    )
    expect(doc.mimeType).toBe('application/msword')
  })

  it('keeps a type the browser did send', async () => {
    const png = await prepareInput(
      input({ fileName: 'scan.bin', mimeType: 'image/png', buffer: Buffer.from('x') }),
    )
    expect(png.mimeType).toBe('image/png')
  })

  it('turns an AVIF image into a PNG, which every model reads', async () => {
    const avif = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#fff' } })
      .avif()
      .toBuffer()
    const out = await prepareInput(
      input({ fileName: 'invoice.avif', mimeType: 'image/avif', buffer: avif }),
    )
    expect(out.mimeType).toBe('image/png')
    expect(out.buffer.subarray(1, 4).toString('latin1')).toBe('PNG')
  })

  it('reports an AVIF that cannot be decoded', async () => {
    await expect(
      prepareInput(
        input({
          fileName: 'broken.avif',
          mimeType: 'image/avif',
          buffer: Buffer.from('not an image'),
        }),
      ),
    ).rejects.toThrow('Could not read broken.avif')
  })
})

describe('Word 97 documents', () => {
  const fixture = readFileSync(join(__dirname, '../../../test/fixtures/brown-butter-sauce.doc'))

  it('turns a .doc file into its text', async () => {
    const text = await textFor(
      input({
        fileName: 'Brown Butter Sauce.DOC',
        mimeType: 'application/msword',
        buffer: fixture,
      }),
    )
    expect(text).toContain('Brown Butter Sauce')
    expect(text).toContain('200\tg\tUnsalted Butter')
  })

  it('reads the UTF-16 text runs of a file whose body the reader cannot find', () => {
    const run = (t: string) => Buffer.from(t, 'utf16le')
    const raw = Buffer.concat([
      Buffer.from([0, 1, 2, 3]),
      run('Whole wheat flour'),
      Buffer.from([0, 0, 9]),
      run('Milk'),
    ])
    expect(utf16Text(raw)).toBe('Whole wheat flour\nMilk')
  })

  it('reports a file that is not a Word document at all', async () => {
    await expect(
      textFor(
        input({
          fileName: 'fake.doc',
          mimeType: 'application/msword',
          buffer: Buffer.from('plain'),
        }),
      ),
    ).rejects.toThrow('Could not read fake.doc')
  })
})

describe('workbooks with many sheets', () => {
  const recipeSheet = (name: string) => [
    [name],
    ['Ingredient', 'Qty', 'Unit'],
    ['Butter', 2, 'kg'],
    ['Flour', 1, 'kg'],
  ]

  it('gives the model every sheet, each under its own name', async () => {
    const buffer = await workbook({
      Contents: [['1', 'Soup']],
      Soup: recipeSheet('Soup'),
      Empty: [],
      Stew: recipeSheet('Stew'),
    })
    const chunks = await textChunks(
      input({ type: 'recipe', fileName: 'book.xlsx', mimeType: SHEET, buffer }),
    )
    expect(chunks.map((chunk) => chunk.split('\n')[0])).toEqual([
      'Sheet: Contents',
      'Sheet: Soup',
      'Sheet: Stew',
    ])
    expect(chunks[1]).toContain('Sheet: Soup\nSoup')
    expect(chunks[2]).toContain('Sheet: Stew\nStew')
    expect(chunks.join('\n')).not.toContain('Sheet: Empty')
  })

  it('gives what a cell shows, not how the workbook stores it', async () => {
    const buffer = await workbook({
      '66': [
        [null, { formula: "'Contents'!B76", result: 'High Altitude Coconut Cake' }],
        ['ct', 'Ingredients', 'Unit'],
        [
          { formula: 'A4+1', result: 2 },
          { richText: [{ text: 'Whole ' }, { text: 'Butter' }] },
          'lbs',
        ],
        [3, 'Kosher Salt', { formula: 'C4*E4' }],
        [4, { text: 'Coco Lopez', hyperlink: 'https://example.com' }, { error: '#REF!' }],
      ],
    })
    const text = await textFor(
      input({ type: 'recipe', fileName: 'book.xlsx', mimeType: SHEET, buffer }),
    )
    expect(text).not.toContain('[object Object]')
    expect(text).toBe(
      '\tHigh Altitude Coconut Cake\nct\tIngredients\tUnit\n2\tWhole Butter\tlbs\n3\tKosher Salt\t\n4\tCoco Lopez\t',
    )
  })

  it('splits a large workbook into parts that each fit, without losing a row', async () => {
    const sheets: Record<string, unknown[][]> = {}
    for (let i = 1; i <= 30; i++) sheets[`R${i}`] = recipeSheet(`Recipe ${i}`)
    const buffer = await workbook(sheets)
    const chunks = await textChunks(
      input({ type: 'recipe', fileName: 'book.xlsx', mimeType: SHEET, buffer }),
      300,
    )
    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(300)
    const all = chunks.join('\n')
    for (let i = 1; i <= 30; i++) expect(all).toContain(`Recipe ${i}\n`)
  })

  it('splits one sheet larger than a part by its rows', async () => {
    const rows = [['Big'], ...Array.from({ length: 60 }, (_, i) => [`Ingredient ${i}`, i, 'g'])]
    const buffer = await workbook({ Big: rows })
    const chunks = await textChunks(
      input({ type: 'recipe', fileName: 'book.xlsx', mimeType: SHEET, buffer }),
      400,
    )
    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks.every((c) => c.startsWith('Sheet: Big'))).toBe(true)
    expect(chunks.join('\n')).toContain('Ingredient 59\t59\tg')
  })

  it('refuses a workbook too large to read in a reasonable number of parts', async () => {
    const sheets: Record<string, unknown[][]> = {}
    for (let i = 1; i <= 40; i++) sheets[`R${i}`] = recipeSheet(`Recipe ${i}`)
    const buffer = await workbook(sheets)
    await expect(
      textChunks(input({ type: 'recipe', fileName: 'huge.xlsx', mimeType: SHEET, buffer }), 100, 3),
    ).rejects.toThrow(
      'Could not read huge.xlsx: it is too large to read in one upload; split it into smaller workbooks',
    )
  })

  it('finds an invoice table on a later sheet', async () => {
    const buffer = await workbook({
      Notes: [['Delivered on Monday']],
      Invoice: [
        ['Dairy Direct'],
        ['Item', 'Quantity', 'Unit', 'Unit Price'],
        ['Butter', 4, 'kg', 9.5],
      ],
    })
    const payload = await parseInvoiceTable(
      input({ fileName: 'inv.xlsx', mimeType: SHEET, buffer }),
    )
    expect(payload.items).toEqual([{ rawName: 'Butter', quantity: 4, unit: 'kg', unitPrice: 9.5 }])
    expect(payload.vendorName).toBe('Dairy Direct')
  })

  it('finds a sales table on a later sheet', async () => {
    const buffer = await workbook({
      Summary: [['Week 38']],
      Sales: [
        ['Menu Item', 'Quantity', 'Unit Price'],
        ['Burger', 3, 9.5],
      ],
    })
    const [payload] = await parseSalesTables(
      input({ type: 'sales', fileName: 's.xlsx', mimeType: SHEET, buffer }),
    )
    expect(payload.items).toEqual([{ menuItemName: 'Burger', quantity: 3, unitPrice: 9.5 }])
  })

  it('writes no unit price when the sheet has no price column, and keeps the line total', async () => {
    const csv = 'Item,Qty,Unit,Total\nLemons,2,ea,1.60\n'
    const payload = await parseInvoiceTable(
      input({
        type: 'invoice',
        fileName: 'inv.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from(csv),
      }),
    )
    expect(payload.items).toEqual([{ rawName: 'Lemons', quantity: 2, unit: 'ea', lineTotal: 1.6 }])
  })

  it('writes no unit price for a price per pound on a case line, and keeps the unit the paper priced in', async () => {
    const csv = 'Item,Qty,Unit,Price\nBeef Chuck,1,case,$9.50/lb\nButter,500 g,,9.50/kg\n'
    const payload = await parseInvoiceTable(
      input({
        type: 'invoice',
        fileName: 'inv.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from(csv),
      }),
    )
    expect(payload.items).toEqual([
      { rawName: 'Beef Chuck', quantity: 1, unit: 'case', priceUnit: 'lb' },
      { rawName: 'Butter', quantity: 500, unit: 'g', unitPrice: 0.0095 },
    ])
  })
})

describe('pricedPer', () => {
  it('converts a price stated per another unit of the same kind, and refuses one that does not convert', () => {
    expect(pricedPer(9.5, 'kg', 'g')).toBe(0.0095)
    expect(pricedPer(9.5, 'lb', 'case')).toBeNull()
    expect(pricedPer(9.5, '', 'case')).toBe(9.5)
  })
})

describe('model extractors', () => {
  type Call = { url: string; init: RequestInit; body: unknown }

  const at = (value: unknown, ...path: (string | number)[]): unknown =>
    path.reduce<unknown>(
      (node, key) => (node as Record<string | number, unknown> | undefined)?.[key],
      value,
    )

  const recording = (answer: unknown, status = 200) => {
    const calls: Call[] = []
    const fake = (async (url: string, init: RequestInit) => {
      calls.push({ url, init, body: JSON.parse(init.body as string) })
      return new Response(typeof answer === 'string' ? answer : JSON.stringify(answer), { status })
    }) as unknown as typeof fetch
    return { calls, fake }
  }

  // Recipes and invoices are read by transcription (transcribe.spec.ts, and 'reading recipes and invoices' below);
  // the request, retry and file-handling mechanics every document type shares are tested on a menu.
  const pdf = input({
    type: 'menu',
    fileName: 'scan.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from('%PDF-1.4'),
  })
  const invoice = {
    name: 'Dinner',
    items: [{ name: 'Burger', price: 12, section: 'Mains' }],
  }
  const geminiSaid = (answer: unknown) => ({
    candidates: [{ content: { parts: [{ text: JSON.stringify(answer) }] } }],
  })
  const claudeSaid = (answer: unknown) => ({
    stop_reason: 'end_turn',
    content: [{ type: 'text', text: JSON.stringify(answer) }],
  })
  const sheetsOf = async (names: string[]) =>
    input({
      type: 'menu',
      fileName: 'book.xlsx',
      mimeType: SHEET,
      buffer: await workbook(
        Object.fromEntries(names.map((name) => [name, [[`Recipe ${name}`], ['Butter', 2, 'kg']]])),
      ),
    })
  const heldUntil = (
    arrivals: number,
    reply: (sheet: string) => unknown,
    order: 'as sent' | 'reversed' = 'as sent',
  ) => {
    const sent: string[] = []
    let inFlight = 0
    let most = 0
    let waiting: (() => void)[] = []
    const release = () => {
      const batch = order === 'reversed' ? waiting.reverse() : waiting
      waiting = []
      batch.forEach((go, i) => setTimeout(go, i * 10))
    }
    const fake = (async (_url: string, init: RequestInit) => {
      const sheet = /Sheet: (\w+)/.exec(String(init.body))?.[1] ?? ''
      sent.push(sheet)
      inFlight += 1
      most = Math.max(most, inFlight)
      await new Promise<void>((go) => {
        waiting.push(go)
        if (waiting.length === arrivals) release()
        else setTimeout(release, 200)
      })
      inFlight -= 1
      return new Response(JSON.stringify(reply(sheet)))
    }) as unknown as typeof fetch
    return { fake, sent, most: () => most }
  }

  it('asks Claude for the documents in a JSON schema, with the file as a document, and reads the answer back', async () => {
    const { calls, fake } = recording({
      stop_reason: 'end_turn',
      content: [
        {
          type: 'text',
          text: JSON.stringify({ documents: [invoice, { ...invoice, name: 'Lunch' }] }),
        },
      ],
    })
    const results = await new ClaudeExtractor({
      apiKey: 'test-key',
      model: 'claude-opus-5-5',
      effort: 'low',
      fetch: fake,
    }).extract(pdf)

    expect(results.map((r) => r.payload)).toEqual([
      { ...invoice, kind: 'menu' },
      { ...invoice, name: 'Lunch', kind: 'menu' },
    ])
    expect(calls).toHaveLength(1)
    const [{ url, init, body }] = calls
    expect(url).toBe('https://api.anthropic.com/v1/messages')
    expect(init.headers).toMatchObject({
      'x-api-key': 'test-key',
      'anthropic-version': '2023-06-01',
    })
    expect(at(body, 'model')).toBe('claude-opus-5-5')
    for (const unsent of ['temperature', 'top_p', 'tools', 'tool_choice'])
      expect(at(body, unsent)).toBeUndefined()
    expect(at(body, 'thinking')).toEqual({ type: 'adaptive' })
    expect(at(body, 'output_config', 'effort')).toBe('low')
    expect(at(body, 'output_config', 'format', 'type')).toBe('json_schema')
    const schema = at(body, 'output_config', 'format', 'schema')
    expect(at(schema, 'additionalProperties')).toBe(false)
    const line = at(schema, 'properties', 'documents', 'items', 'properties', 'items', 'items')
    expect(at(line, 'properties', 'price')).toEqual({ type: 'number' })
    expect(at(line, 'additionalProperties')).toBe(false)
    expect(at(body, 'messages', 0, 'content', 0)).toEqual({
      type: 'document',
      source: {
        type: 'base64',
        media_type: 'application/pdf',
        data: Buffer.from('%PDF-1.4').toString('base64'),
      },
    })
  })

  it('sends Gemini no temperature, asks it to think at a low level, and reads the answer past a thought it shares', async () => {
    const { calls, fake } = recording({
      candidates: [
        {
          content: {
            parts: [
              { text: 'weighing the columns', thought: true },
              { text: JSON.stringify({ documents: [invoice] }) },
            ],
          },
        },
      ],
    })
    const results = await new GeminiExtractor({ apiKey: 'k', model: 'm', fetch: fake }).extract(pdf)
    expect(results.map((r) => r.payload)).toEqual([{ ...invoice, kind: 'menu' }])
    const config = at(calls[0].body, 'generationConfig') as Record<string, unknown>
    expect(config).not.toHaveProperty('temperature')
    expect(config.thinkingConfig).toEqual({ thinkingLevel: 'low' })
  })

  it('fails a Claude answer its token limit cut short', async () => {
    const cut = recording({
      stop_reason: 'max_tokens',
      content: [{ type: 'text', text: JSON.stringify({ documents: [] }) }],
    })
    const refusal = await new ClaudeExtractor({ apiKey: 'k', model: 'm', fetch: cut.fake })
      .extract(pdf)
      .catch((e: unknown) => e)
    expect(refusal).toBeInstanceOf(ExtractionRefused)
    expect((refusal as Error).message).toContain('the answer was cut short')
  })

  it('asks Gemini once more when its answer breaks off, and reads the second answer', async () => {
    const answers = [
      { candidates: [{ content: { parts: [{ text: '{"documents": [{"vendorName": "Dairy' }] } }] },
      {
        candidates: [{ content: { parts: [{ text: JSON.stringify({ documents: [invoice] }) }] } }],
      },
    ]
    let calls = 0
    const fake = (async () =>
      new Response(JSON.stringify(answers[calls++]), { status: 200 })) as unknown as typeof fetch
    const results = await new GeminiExtractor({ apiKey: 'k', model: 'm', fetch: fake }).extract(pdf)
    expect(calls).toBe(2)
    expect(results.map((r) => r.payload)).toEqual([{ ...invoice, kind: 'menu' }])
  })

  it('asks Gemini once more when it stops at its token limit, and fails a second answer cut short', async () => {
    const cut = recording({
      candidates: [
        {
          finishReason: 'MAX_TOKENS',
          content: { parts: [{ text: JSON.stringify({ documents: [invoice] }) }] },
        },
      ],
    })
    const refusal = await new GeminiExtractor({ apiKey: 'k', model: 'm', fetch: cut.fake })
      .extract(pdf)
      .catch((e: unknown) => e)
    expect(cut.calls).toHaveLength(2)
    expect(refusal).toBeInstanceOf(ExtractionRefused)
    expect((refusal as Error).message).toContain('the answer was cut short')
  })

  it('says on every result which model and prompt read it and the tokens every request spent', async () => {
    const g = recording({
      ...geminiSaid({ documents: [invoice, { ...invoice, name: 'Lunch' }] }),
      usageMetadata: { promptTokenCount: 1200, candidatesTokenCount: 250, thoughtsTokenCount: 50 },
    })
    const fromGemini = await new GeminiExtractor({
      apiKey: 'k',
      model: 'gemini-3.8-flash',
      fetch: g.fake,
    }).extract(pdf)
    const readByGemini = {
      model: 'gemini-3.8-flash',
      promptVersion: PROMPT_VERSION,
      inputTokens: 1200,
      outputTokens: 300,
    }
    expect(fromGemini.map((r) => r.readBy)).toEqual([readByGemini, readByGemini])
    const c = recording({
      ...claudeSaid({ documents: [invoice] }),
      usage: { input_tokens: 900, output_tokens: 400 },
    })
    const fromClaude = await new ClaudeExtractor({
      apiKey: 'k',
      model: 'claude-opus-5-5',
      fetch: c.fake,
    }).extract(pdf)
    expect(fromClaude[0].readBy).toEqual({
      model: 'claude-opus-5-5',
      promptVersion: PROMPT_VERSION,
      inputTokens: 900,
      outputTokens: 400,
    })
  })

  it('adds up the tokens of every sheet of a workbook on each of its results', async () => {
    const held = heldUntil(3, (sheet) => ({
      ...geminiSaid({ documents: [{ name: `Recipe ${sheet}`, items: [] }] }),
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10 },
    }))
    const results = await new GeminiExtractor({
      apiKey: 'k',
      model: 'm',
      fetch: held.fake,
    }).extract(await sheetsOf(['R1', 'R2', 'R3']))
    expect(results.map((r) => [r.readBy.inputTokens, r.readBy.outputTokens])).toEqual([
      [300, 30],
      [300, 30],
      [300, 30],
    ])
  })

  it('marks what the stub reads as the stub, and a sheet a model extractor read itself as the spreadsheet, with no tokens', async () => {
    const csv = input({
      fileName: 'inv.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from('Item,Quantity,Unit,Unit Price\nButter,4,kg,9.5\n'),
    })
    const json = input({
      fileName: 'x.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify({ kind: 'invoice', items: [] })),
    })
    const none = { promptVersion: PROMPT_VERSION, inputTokens: 0, outputTokens: 0 }
    const stub = new StubExtractor()
    for (const file of [csv, pdf, json])
      expect((await stub.extract(file))[0].readBy).toEqual({ model: 'stub', ...none })
    const g = recording({})
    const fromSheet = await new GeminiExtractor({ apiKey: 'k', model: 'm', fetch: g.fake }).extract(
      csv,
    )
    expect(fromSheet[0].readBy).toEqual({ model: 'spreadsheet', ...none })
    expect(g.calls).toHaveLength(0)
  })

  it('says so when Claude declines to read a file', async () => {
    const declined = recording({ stop_reason: 'refusal', content: [] })
    await expect(
      new ClaudeExtractor({ apiKey: 'k', model: 'm', fetch: declined.fake }).extract(pdf),
    ).rejects.toThrow('Claude declined to read this file')
  })

  it('hands Claude an image as an image and a Word file as its text', async () => {
    const { calls, fake } = recording({
      content: [{ type: 'text', text: JSON.stringify({ documents: [] }) }],
    })
    const claude = new ClaudeExtractor({ apiKey: 'k', model: 'm', fetch: fake })
    await claude.extract(
      input({ type: 'menu', fileName: 'a.png', mimeType: 'image/png', buffer: Buffer.from('png') }),
    )
    await claude.extract(
      input({
        type: 'menu',
        fileName: 'a.docx',
        mimeType: WORD,
        buffer: await docx(['Butter 4 kg']),
      }),
    )
    expect(at(calls[0].body, 'messages', 0, 'content', 0)).toMatchObject({
      type: 'image',
      source: { media_type: 'image/png' },
    })
    expect(at(calls[1].body, 'messages', 0, 'content', 0)).toEqual({
      type: 'text',
      text: 'Butter 4 kg',
    })
  })

  it('reads a spreadsheet itself and spends no model call on it, whichever model is chosen', async () => {
    const csv = input({
      fileName: 'inv.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from('Item,Quantity,Unit,Unit Price\nButter,4,kg,9.5\n'),
    })
    const claude = recording({})
    const gemini = recording({})
    await new ClaudeExtractor({ apiKey: 'k', model: 'm', fetch: claude.fake }).extract(csv)
    await new GeminiExtractor({ apiKey: 'k', model: 'm', fetch: gemini.fake }).extract(csv)
    expect(claude.calls).toHaveLength(0)
    expect(gemini.calls).toHaveLength(0)
  })

  it('hands a model the sales sheet it could not read itself', async () => {
    const csv = input({
      type: 'sales',
      fileName: 's.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from('Plate,Qty Sold\nSoup,4\n'),
    })
    const sales = {
      date: '2026-09-30',
      items: [{ menuItemName: 'Soup', quantity: 4, unitPrice: 6 }],
    }
    const gemini = recording({
      candidates: [{ content: { parts: [{ text: JSON.stringify({ documents: [sales] }) }] } }],
    })
    const results = await new GeminiExtractor({
      apiKey: 'k',
      model: 'm',
      fetch: gemini.fake,
    }).extract(csv)
    expect(gemini.calls).toHaveLength(1)
    expect(results.map((r) => r.payload)).toEqual([{ ...sales, kind: 'sales' }])
  })

  it('hands a model the sheet it could not read itself', async () => {
    const csv = input({
      fileName: 'inv.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from('Item,Code,Weight,Price\nButter,DD-1,4,9.5\n'),
    })
    const row = {
      lines: [3],
      kind: 'item',
      itemCodeText: 'DD-1',
      descriptionText: 'Butter',
      qtyOrderedText: null,
      qtyShippedText: '4',
      unitText: null,
      packText: null,
      unitPriceText: '9.5',
      priceUnitText: null,
      weightText: null,
      extendedPriceText: null,
      legibility: 'clear',
    }
    const gemini = recording(
      geminiSaid({
        documentKind: 'invoice',
        invoices: [
          {
            vendorText: null,
            invoiceNumberText: null,
            invoiceDateText: null,
            rows: [row],
            subtotalText: null,
            taxText: null,
            otherChargesText: null,
            totalText: null,
          },
        ],
      }),
    )
    const results = await new GeminiExtractor({
      apiKey: 'k',
      model: 'm',
      fetch: gemini.fake,
    }).extract(csv)
    expect(gemini.calls).toHaveLength(1)
    expect(String(at(gemini.calls[0].body, 'contents', 0, 'parts', 0, 'text'))).toContain(
      '[3] Butter\tDD-1\t4\t9.5',
    )
    expect(results.map((r) => r.payload)).toEqual([
      {
        kind: 'invoice',
        items: [
          {
            rawName: 'Butter',
            sku: 'DD-1',
            quantity: 4,
            unit: '',
            unitPrice: 9.5,
            kind: 'product',
          },
        ],
      },
    ])
  })

  it('fails the job with the provider status, and when the model answers without the documents', async () => {
    const refused = recording('{"error":{"type":"authentication_error"}}', 401)
    await expect(
      new ClaudeExtractor({ apiKey: 'k', model: 'm', fetch: refused.fake }).extract(pdf),
    ).rejects.toThrow(/Claude 401: .*authentication_error/)
    const silent = recording({ content: [] })
    await expect(
      new ClaudeExtractor({ apiKey: 'k', model: 'm', fetch: silent.fake }).extract(pdf),
    ).rejects.toThrow('Claude returned no content')
    const shapeless = recording({ content: [{ type: 'text', text: JSON.stringify({ invoice }) }] })
    await expect(
      new ClaudeExtractor({ apiKey: 'k', model: 'm', fetch: shapeless.fake }).extract(pdf),
    ).rejects.toThrow('Claude returned no documents')
  })

  it('marks a refusal a second attempt cannot change, and leaves a busy or failing provider to be tried again', async () => {
    const outcome = async (answer: unknown, status: number) =>
      new GeminiExtractor({
        apiKey: 'k',
        model: 'm',
        fetch: recording(answer, status).fake,
        retryWaitMs: [0, 0],
      })
        .extract(pdf)
        .then(
          () => 'read',
          (e: Error) => (e instanceof ExtractionRefused ? 'refused' : 'again'),
        )
    expect(await outcome('{"error":"bad request"}', 400)).toBe('refused')
    expect(await outcome('{"error":"forbidden"}', 403)).toBe('refused')
    expect(await outcome('{"error":"slow down"}', 429)).toBe('again')
    expect(await outcome('{"error":"unavailable"}', 503)).toBe('again')
    expect(
      await outcome({ candidates: [{ content: { parts: [{ text: '{"documents": [' }] } }] }, 200),
    ).toBe('refused')
  })

  it('gives a model call a deadline', async () => {
    const { calls, fake } = recording({
      candidates: [{ content: { parts: [{ text: JSON.stringify({ documents: [invoice] }) }] } }],
    })
    await new GeminiExtractor({ apiKey: 'k', model: 'm', fetch: fake }).extract(pdf)
    expect(calls[0].init.signal).toBeInstanceOf(AbortSignal)
  })

  it('asks a sales report for dates the calendar can read, and for sold dishes rather than the totals around them', async () => {
    const { calls, fake } = recording({
      content: [{ type: 'text', text: JSON.stringify({ documents: [] }) }],
    })
    const claude = new ClaudeExtractor({ apiKey: 'k', model: 'm', fetch: fake })
    await claude.extract(
      input({
        type: 'sales',
        fileName: 'day.jpg',
        mimeType: 'image/jpeg',
        buffer: Buffer.from('jpg'),
      }),
    )
    const text = (call: Call) => String(at(call.body, 'messages', 0, 'content', 1, 'text'))
    expect(text(calls[0])).toContain('as YYYY-MM-DD')
    expect(text(calls[0])).toMatch(/not a menu item \(category or department totals, taxes/)
  })

  it('reads a menu workbook one part at a time and returns what every part found', async () => {
    const sheets: Record<string, unknown[][]> = {}
    for (let i = 1; i <= 12; i++)
      sheets[`R${i}`] = [
        [`Recipe ${i}`],
        ...Array.from({ length: 200 }, (_, j) => [`Item ${j}`, j, 'g']),
      ]
    const buffer = await workbook(sheets)
    const recipe = (name: string) => ({ name, items: [] })
    let n = 0
    const calls: unknown[] = []
    const fake = (async (_url: string, init: RequestInit) => {
      calls.push(JSON.parse(init.body as string))
      n += 1
      return new Response(
        JSON.stringify({
          candidates: [
            { content: { parts: [{ text: JSON.stringify({ documents: [recipe(`R${n}`)] }) }] } },
          ],
        }),
      )
    }) as unknown as typeof fetch
    const results = await new GeminiExtractor({ apiKey: 'k', model: 'm', fetch: fake }).extract(
      input({ type: 'menu', fileName: 'book.xlsx', mimeType: SHEET, buffer }),
    )
    expect(calls.length).toBeGreaterThan(1)
    expect(results).toHaveLength(calls.length)
    expect(at(calls[0], 'contents', 0, 'parts', 0, 'text')).toContain('Sheets that hold no menu')
    expect(String(at(calls[1], 'contents', 0, 'parts', 1, 'text'))).toMatch(/^Sheet: R\d+/)
  })

  it('hands a model a Word 97 file as its text', async () => {
    const { calls, fake } = recording(claudeSaid({ k: 'recipe', r: [] }))
    const fixture = readFileSync(join(__dirname, '../../../test/fixtures/brown-butter-sauce.doc'))
    await new ClaudeExtractor({ apiKey: 'k', model: 'm', fetch: fake }).extract(
      input({
        type: 'recipe',
        fileName: 'sauce.doc',
        mimeType: 'application/msword',
        buffer: fixture,
      }),
    )
    expect(String(at(calls[0].body, 'messages', 0, 'content', 0, 'text'))).toMatch(
      /^DOCUMENT:\n\[1\] [\s\S]*Unsalted Butter/,
    )
  })

  it('asks Gemini for the same shape in its own schema dialect', async () => {
    const { calls, fake } = recording({
      candidates: [{ content: { parts: [{ text: JSON.stringify({ documents: [invoice] }) }] } }],
    })
    const results = await new GeminiExtractor({
      apiKey: 'g-key',
      model: 'gemini-x',
      fetch: fake,
    }).extract(pdf)
    expect(results[0].payload).toEqual({ ...invoice, kind: 'menu' })
    expect(calls[0].url).toContain('/models/gemini-x:generateContent?key=g-key')
    expect(
      at(calls[0].body, 'generationConfig', 'responseSchema', 'properties', 'documents', 'type'),
    ).toBe('ARRAY')
    expect(at(calls[0].body, 'contents', 0, 'parts', 1)).toEqual({
      inline_data: {
        mime_type: 'application/pdf',
        data: Buffer.from('%PDF-1.4').toString('base64'),
      },
    })
  })

  it('ends a sales sheet with no quantity column the same way on the stub and on both models, with no model call', async () => {
    const sheet = input({
      type: 'sales',
      fileName: 'net.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from('Dish,Net Sales\nPasta Marinara,150.00\nCaesar,80.00\n'),
    })
    const claude = recording({})
    const gemini = recording({})
    for (const extractor of [
      new StubExtractor(),
      new ClaudeExtractor({ apiKey: 'k', model: 'm', fetch: claude.fake }),
      new GeminiExtractor({ apiKey: 'k', model: 'm', fetch: gemini.fake }),
    ]) {
      const refusal = await extractor.extract(sheet).catch((e: unknown) => e)
      expect(refusal).toBeInstanceOf(ExtractionRefused)
      expect((refusal as Error).message).toMatch(/^Could not read net\.csv: no quantity column/)
    }
    expect(claude.calls).toHaveLength(0)
    expect(gemini.calls).toHaveLength(0)
  })

  it('reads the sheet that counts portions and records why the sheet that states only money was not read', async () => {
    const file = input({
      type: 'sales',
      fileName: 'week.xlsx',
      mimeType: SHEET,
      buffer: await workbook({
        Mon: [
          ['Item', 'Qty', 'Price'],
          ['Soup', 2, 6],
        ],
        Tue: [
          ['Dish', 'Net Sales'],
          ['Soup', 18],
        ],
      }),
    })
    const gemini = recording({})
    for (const extractor of [
      new StubExtractor(),
      new GeminiExtractor({ apiKey: 'k', model: 'm', fetch: gemini.fake }),
    ]) {
      const results = await extractor.extract(file)
      expect(results.map(({ payload, refused }) => ({ payload, refused }))).toEqual([
        {
          payload: { kind: 'sales', items: [{ menuItemName: 'Soup', quantity: 2, unitPrice: 6 }] },
          refused: undefined,
        },
        {
          payload: { kind: 'sales', items: [] },
          refused: expect.stringMatching(
            /^Could not read week\.xlsx, sheet Tue: no quantity column/,
          ) as unknown as string,
        },
      ])
    }
    expect(gemini.calls).toHaveLength(0)
  })

  it('sends every sheet of a workbook at once and returns what they hold in sheet order, on both models', async () => {
    const book = await sheetsOf(['R1', 'R2', 'R3'])
    const recipe = (sheet: string) => ({ documents: [{ name: `Recipe ${sheet}`, items: [] }] })
    const gemini = heldUntil(3, (sheet) => geminiSaid(recipe(sheet)), 'reversed')
    const claude = heldUntil(3, (sheet) => claudeSaid(recipe(sheet)), 'reversed')
    for (const [extractor, held] of [
      [new GeminiExtractor({ apiKey: 'k', model: 'm', fetch: gemini.fake }), gemini],
      [new ClaudeExtractor({ apiKey: 'k', model: 'm', fetch: claude.fake }), claude],
    ] as const) {
      const results = await extractor.extract(book)
      expect(held.most()).toBe(3)
      expect(held.sent).toEqual(['R1', 'R2', 'R3'])
      expect(results.map((r) => (r.payload as { name: string }).name)).toEqual([
        'Recipe R1',
        'Recipe R2',
        'Recipe R3',
      ])
    }
  })

  it('keeps no more than four sheets of a workbook in flight', async () => {
    const names = Array.from({ length: 10 }, (_, i) => `R${i + 1}`)
    const gemini = heldUntil(4, (sheet) =>
      geminiSaid({ documents: [{ name: `Recipe ${sheet}`, items: [] }] }),
    )
    const results = await new GeminiExtractor({
      apiKey: 'k',
      model: 'm',
      fetch: gemini.fake,
    }).extract(await sheetsOf(names))
    expect(gemini.most()).toBe(4)
    expect([...gemini.sent].sort()).toEqual([...names].sort())
    expect(results.map((r) => (r.payload as { name: string }).name)).toEqual(
      names.map((name) => `Recipe ${name}`),
    )
  })

  it('makes one request for a workbook of one sheet and none for an empty sheet', async () => {
    const one = input({
      type: 'menu',
      fileName: 'book.xlsx',
      mimeType: SHEET,
      buffer: await workbook({ Soup: [['Recipe Soup'], ['Butter', 2, 'kg']], Empty: [] }),
    })
    const { calls, fake } = recording(geminiSaid({ documents: [] }))
    await new GeminiExtractor({ apiKey: 'k', model: 'm', fetch: fake }).extract(one)
    expect(calls).toHaveLength(1)
  })

  it('fails the whole workbook when one sheet fails, and returns nothing it read', async () => {
    const fake = (async (_url: string, init: RequestInit) =>
      /Sheet: R2/.test(String(init.body))
        ? new Response('{"error":"bad request"}', { status: 400 })
        : new Response(
            JSON.stringify(geminiSaid({ documents: [{ name: 'Read', items: [] }] })),
          )) as unknown as typeof fetch
    await expect(
      new GeminiExtractor({ apiKey: 'k', model: 'm', fetch: fake }).extract(
        await sheetsOf(['R1', 'R2', 'R3']),
      ),
    ).rejects.toThrow(/Gemini 400/)
  })

  const bothModels = (answer: unknown) => [
    new GeminiExtractor({ apiKey: 'k', model: 'm', fetch: recording(geminiSaid(answer)).fake }),
    new ClaudeExtractor({ apiKey: 'k', model: 'm', fetch: recording(claudeSaid(answer)).fake }),
  ]

  it('lets either model answer that the file is not the type asked for, in a sentence beside the documents', async () => {
    const g = recording(geminiSaid({ documents: [] }))
    await new GeminiExtractor({ apiKey: 'k', model: 'm', fetch: g.fake }).extract(pdf)
    const asked = at(g.calls[0].body, 'generationConfig', 'responseSchema')
    expect(at(asked, 'properties', 'notThisType')).toEqual({ type: 'STRING', nullable: true })
    expect(at(asked, 'required')).toEqual(['documents'])
    expect(String(at(g.calls[0].body, 'contents', 0, 'parts', 0, 'text'))).toContain(
      'When the file is not a menu at all, return no entry in "documents" and set "notThisType" to one sentence',
    )
    const c = recording(claudeSaid({ documents: [] }))
    await new ClaudeExtractor({ apiKey: 'k', model: 'm', fetch: c.fake }).extract(pdf)
    expect(
      at(c.calls[0].body, 'output_config', 'format', 'schema', 'properties', 'notThisType'),
    ).toEqual({ type: ['string', 'null'] })
  })

  it('fails a file either model says is not a menu, with the model reason', async () => {
    const reason = 'It is a recipe for tomato soup, with its ingredients and method.'
    for (const extractor of bothModels({ documents: [], notThisType: reason })) {
      const refusal = await extractor.extract(pdf).catch((e: unknown) => e)
      expect(refusal).toBeInstanceOf(ExtractionRefused)
      expect((refusal as Error).message).toBe(`This file is not a menu: ${reason}`)
    }
  })

  it('reads the entries of an answer that also gives a reason, and takes an empty or blank reason as none', async () => {
    const cases: [unknown, number][] = [
      [{ documents: [invoice], notThisType: 'It looks more like a delivery note.' }, 1],
      [{ documents: [], notThisType: null }, 0],
      [{ documents: [] }, 0],
      [{ documents: [], notThisType: '' }, 0],
      [{ documents: [], notThisType: '   ' }, 0],
    ]
    for (const [answer, found] of cases)
      for (const extractor of bothModels(answer))
        expect(await extractor.extract(pdf)).toHaveLength(found)
  })

  it('fails a workbook only when none of its sheets reads as the type asked for', async () => {
    const book = await sheetsOf(['Contents', 'Soup'])
    const contents = { documents: [], notThisType: 'This sheet is a table of contents.' }
    const someRead = heldUntil(2, (sheet) =>
      geminiSaid(sheet === 'Soup' ? { documents: [{ name: 'Recipe Soup', items: [] }] } : contents),
    )
    const read = await new GeminiExtractor({
      apiKey: 'k',
      model: 'm',
      fetch: someRead.fake,
    }).extract(book)
    expect(read.map((r) => (r.payload as { name: string }).name)).toEqual(['Recipe Soup'])
    const noneRead = heldUntil(2, () => geminiSaid(contents))
    await expect(
      new GeminiExtractor({ apiKey: 'k', model: 'm', fetch: noneRead.fake }).extract(book),
    ).rejects.toThrow('This file is not a menu: This sheet is a table of contents.')
  })

  const photoOf = (width: number, height: number) =>
    sharp({ create: { width, height, channels: 3, background: { r: 200, g: 120, b: 40 } } })
      .jpeg()
      .toBuffer()
  const pdfWhole = {
    inline_data: { mime_type: 'application/pdf', data: Buffer.from('%PDF-1.4').toString('base64') },
  }

  it('sends the photo a PDF holds as an image of its own bytes, and not the PDF, when the page has no text', async () => {
    const jpeg = await photoOf(1200, 900)
    const reader = async () => ({
      text: false,
      photos: [{ mimeType: 'image/jpeg' as const, data: jpeg }],
    })
    const g = recording(geminiSaid({ documents: [invoice] }))
    const c = recording(claudeSaid({ documents: [invoice] }))
    await new GeminiExtractor({ apiKey: 'k', model: 'm', fetch: g.fake, pdf: reader }).extract(pdf)
    await new ClaudeExtractor({ apiKey: 'k', model: 'm', fetch: c.fake, pdf: reader }).extract(pdf)
    const parts = at(g.calls[0].body, 'contents', 0, 'parts') as unknown[]
    expect(parts).toHaveLength(2)
    expect(parts[1]).toEqual({
      inline_data: { mime_type: 'image/jpeg', data: jpeg.toString('base64') },
      media_resolution: { level: 'MEDIA_RESOLUTION_MEDIUM' },
    })
    expect(Buffer.from(String(at(parts[1], 'inline_data', 'data')), 'base64').equals(jpeg)).toBe(
      true,
    )
    const content = at(c.calls[0].body, 'messages', 0, 'content') as unknown[]
    expect(content).toHaveLength(2)
    expect(content[0]).toEqual({
      type: 'image',
      source: { type: 'base64', media_type: 'image/jpeg', data: jpeg.toString('base64') },
    })
    expect(content[1]).toMatchObject({ type: 'text' })
  })

  it('sends the PDF and its photo together when the page also has text', async () => {
    const jpeg = await photoOf(1200, 900)
    const reader = async () => ({
      text: true,
      photos: [{ mimeType: 'image/jpeg' as const, data: jpeg }],
    })
    const g = recording(geminiSaid({ documents: [invoice] }))
    const c = recording(claudeSaid({ documents: [invoice] }))
    await new GeminiExtractor({ apiKey: 'k', model: 'm', fetch: g.fake, pdf: reader }).extract(pdf)
    await new ClaudeExtractor({ apiKey: 'k', model: 'm', fetch: c.fake, pdf: reader }).extract(pdf)
    const parts = at(g.calls[0].body, 'contents', 0, 'parts') as unknown[]
    expect(parts).toHaveLength(3)
    expect(parts[1]).toEqual(pdfWhole)
    expect(at(parts[2], 'inline_data', 'mime_type')).toBe('image/jpeg')
    const content = at(c.calls[0].body, 'messages', 0, 'content') as unknown[]
    expect(content.map((part) => at(part, 'type'))).toEqual(['document', 'image', 'text'])
  })

  it('sends a PDF whole when it holds no photo big enough, or its photos cannot be read', async () => {
    for (const reader of [async () => ({ text: true, photos: [] }), async () => null]) {
      const g = recording(geminiSaid({ documents: [invoice] }))
      await new GeminiExtractor({ apiKey: 'k', model: 'm', fetch: g.fake, pdf: reader }).extract(
        pdf,
      )
      const parts = at(g.calls[0].body, 'contents', 0, 'parts') as unknown[]
      expect(parts).toHaveLength(2)
      expect(parts[1]).toEqual(pdfWhole)
    }
  })

  it('sends a PDF whole and warns once when pdfimages is not on the machine', async () => {
    const warn = jest.fn()
    const missing: Run = async () => {
      throw Object.assign(new Error('spawn pdfimages ENOENT'), { code: 'ENOENT' })
    }
    const g = recording(geminiSaid({ documents: [invoice] }))
    await new GeminiExtractor({
      apiKey: 'k',
      model: 'm',
      fetch: g.fake,
      pdf: (buffer) => pdfPhotos(buffer, missing, warn),
    }).extract(pdf)
    expect(at(g.calls[0].body, 'contents', 0, 'parts', 1)).toEqual(pdfWhole)
    expect(warn).toHaveBeenCalledTimes(1)
  })

  const withPoppler = spawnSync('pdfimages', ['-v']).error ? it.skip : it

  withPoppler(
    'takes the photo out of a real PDF and sends exactly its bytes, on both models',
    async () => {
      const jpeg = await photoOf(1200, 900)
      const scan = input({
        type: 'menu',
        fileName: 'scan.pdf',
        mimeType: 'application/pdf',
        buffer: pdfOf({ photo: { jpeg, width: 1200, height: 900 } }),
      })
      const g = recording(geminiSaid({ documents: [invoice] }))
      const c = recording(claudeSaid({ documents: [invoice] }))
      await new GeminiExtractor({ apiKey: 'k', model: 'm', fetch: g.fake }).extract(scan)
      await new ClaudeExtractor({ apiKey: 'k', model: 'm', fetch: c.fake }).extract(scan)
      const files = (at(g.calls[0].body, 'contents', 0, 'parts') as unknown[]).slice(1)
      expect(files).toHaveLength(1)
      expect(at(files[0], 'inline_data', 'mime_type')).toBe('image/jpeg')
      expect(Buffer.from(String(at(files[0], 'inline_data', 'data')), 'base64').equals(jpeg)).toBe(
        true,
      )
      const content = at(c.calls[0].body, 'messages', 0, 'content') as unknown[]
      expect(content.map((part) => at(part, 'type'))).toEqual(['image', 'text'])
      expect(Buffer.from(String(at(content[0], 'source', 'data')), 'base64').equals(jpeg)).toBe(
        true,
      )
    },
  )
})

describe('reading the edges of a file', () => {
  it('reads a CSV saved in big-endian UTF-16', async () => {
    const le = Buffer.from('Item,Qty,Unit price\nCrème fraîche,2,4.5\n', 'utf16le')
    const be = Buffer.alloc(le.length)
    for (let i = 0; i < le.length; i += 2) {
      be[i] = le[i + 1]
      be[i + 1] = le[i]
    }
    const csv = input({
      fileName: 'be.csv',
      mimeType: 'text/csv',
      buffer: Buffer.concat([Buffer.from([0xfe, 0xff]), be]),
    })
    expect((await parseInvoiceTable(csv)).items).toEqual([
      expect.objectContaining({ rawName: 'Crème fraîche', quantity: 2, unitPrice: 4.5 }),
    ])
  })

  it('takes the day of a sales report from a date and time printed above the header', async () => {
    const at = new Date(2026, 8, 10, 15, 30)
    const sheet = input({
      type: 'sales',
      fileName: 'day.xlsx',
      mimeType: SHEET,
      buffer: await workbook({ Sales: [[at], ['Item', 'Qty', 'Price'], ['Soup', 2, 5]] }),
    })
    expect(await parseSalesTables(sheet)).toEqual([
      { kind: 'sales', date: at.toISOString().slice(0, 10), items: [expect.anything()] },
    ])
  })

  it('reads a sales sheet with a header and no lines as a report with nothing sold', async () => {
    const csv = input({
      type: 'sales',
      fileName: 'empty.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from('Item,Qty,Price\n'),
    })
    expect(await parseSalesTables(csv)).toEqual([{ kind: 'sales', items: [] }])
  })

  it('reports a zip that carries no Word document', async () => {
    const zip = new JSZip()
    zip.file('notes.txt', 'not a document')
    const file = input({
      fileName: 'empty.docx',
      mimeType: WORD,
      buffer: await zip.generateAsync({ type: 'nodebuffer' }),
    })
    await expect(docxToText(file)).rejects.toThrow(/no word\/document\.xml inside/)
  })

  it('turns a character written as a hexadecimal entity into the character', async () => {
    const file = input({
      fileName: 'hex.docx',
      mimeType: WORD,
      buffer: await docx(['Cr&#xE8;me &#x26; butter']),
    })
    expect(await docxToText(file)).toBe('Crème & butter')
  })

  it('reports a Gemini answer that carries no content', async () => {
    const fake = (async () =>
      new Response(JSON.stringify({ candidates: [] }), { status: 200 })) as unknown as typeof fetch
    const pdf = input({
      fileName: 'scan.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF-1.4'),
    })
    await expect(
      new GeminiExtractor({ apiKey: 'k', model: 'm', fetch: fake }).extract(pdf),
    ).rejects.toThrow('Gemini returned no content')
  })
})
