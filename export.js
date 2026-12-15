// Excel (.xlsx) download helper used by every "Download Excel" button.
const ExcelJS = require('exceljs');

// A cell that starts with = + - @ could run as a formula when opened in Excel. Keep it as plain text.
const safeCell = v => (typeof v === 'string' && /^[=+\-@\t\r]/.test(v) ? "'" + v : v);

async function sendXlsx(res, fileName, sheets) {
  const wb = new ExcelJS.Workbook();
  wb.created = new Date();
  for (const s of sheets) {
    const ws = wb.addWorksheet(String(s.name || 'Sheet1').replace(/[\\/?*[\]:]/g, ' ').slice(0, 31));
    ws.columns = s.columns.map(c => ({ header: c.header, key: c.key, width: c.width || 16, style: c.numFmt ? { numFmt: c.numFmt } : {} }));
    (s.rows || []).forEach(r => {
      const o = {};
      Object.keys(r).forEach(k => { o[k] = safeCell(r[k]); });
      ws.addRow(o);
    });
    const head = ws.getRow(1);
    head.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    head.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF384C7B' } };
    ws.views = [{ state: 'frozen', ySplit: 1 }];
    if (s.columns.length) ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: s.columns.length } };
  }
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${fileName.replace(/[^\w.-]/g, '_')}"`);
  await wb.xlsx.write(res);
  res.end();
}

const money = { numFmt: '#,##0.00' };
module.exports = { sendXlsx, money };
