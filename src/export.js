/*
 * Export writers: XLSX, CSV and plaintext.
 *
 * The XLSX writer builds the OOXML package and ZIP container by hand so the
 * page stays a single self-contained file with no CDN dependency (which also
 * means it works offline and inside a strict CSP).
 */
var GCExport = (function () {
  'use strict';

  /* ------------------------------------------------------------------ crc32 */

  var CRC_TABLE = (function () {
    var table = new Int32Array(256);
    for (var n = 0; n < 256; n++) {
      var c = n;
      for (var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      table[n] = c;
    }
    return table;
  })();

  function crc32(bytes) {
    var c = -1;
    for (var i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ -1) >>> 0;
  }

  var encoder = new TextEncoder();

  /* -------------------------------------------------------------------- zip */

  // Store-only ZIP (no DEFLATE). Stat sheets are small and Excel reads stored
  // entries fine, which buys a compressor's worth of code for nothing.
  function zip(files) {
    var chunks = [];
    var central = [];
    var offset = 0;

    function u16(v) { return [v & 0xFF, (v >>> 8) & 0xFF]; }
    function u32(v) { return [v & 0xFF, (v >>> 8) & 0xFF, (v >>> 16) & 0xFF, (v >>> 24) & 0xFF]; }

    var now = new Date();
    var dosTime = ((now.getHours() & 0x1F) << 11) | ((now.getMinutes() & 0x3F) << 5) | ((now.getSeconds() / 2) & 0x1F);
    var dosDate = (((now.getFullYear() - 1980) & 0x7F) << 9) | (((now.getMonth() + 1) & 0x0F) << 5) | (now.getDate() & 0x1F);

    files.forEach(function (file) {
      var nameBytes = encoder.encode(file.name);
      var dataBytes = typeof file.data === 'string' ? encoder.encode(file.data) : file.data;
      var sum = crc32(dataBytes);

      var localHeader = [].concat(
        u32(0x04034B50), u16(20), u16(0x0800), u16(0),
        u16(dosTime), u16(dosDate),
        u32(sum), u32(dataBytes.length), u32(dataBytes.length),
        u16(nameBytes.length), u16(0)
      );
      chunks.push(new Uint8Array(localHeader), nameBytes, dataBytes);

      central.push([].concat(
        u32(0x02014B50), u16(20), u16(20), u16(0x0800), u16(0),
        u16(dosTime), u16(dosDate),
        u32(sum), u32(dataBytes.length), u32(dataBytes.length),
        u16(nameBytes.length), u16(0), u16(0), u16(0), u16(0),
        u32(0), u32(offset)
      ));
      central.push(nameBytes);

      offset += localHeader.length + nameBytes.length + dataBytes.length;
    });

    var centralBytes = [];
    central.forEach(function (part) {
      if (part instanceof Uint8Array) {
        for (var i = 0; i < part.length; i++) centralBytes.push(part[i]);
      } else {
        centralBytes = centralBytes.concat(part);
      }
    });

    var end = [].concat(
      u32(0x06054B50), u16(0), u16(0),
      u16(files.length), u16(files.length),
      u32(centralBytes.length), u32(offset), u16(0)
    );

    chunks.push(new Uint8Array(centralBytes), new Uint8Array(end));
    return new Blob(chunks, { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  }

  /* ------------------------------------------------------------------ ooxml */

  function esc(value) {
    return String(value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      // Excel rejects most control characters outright.
      .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');
  }

  function colName(index) {
    var name = '';
    index += 1;
    while (index > 0) {
      var rem = (index - 1) % 26;
      name = String.fromCharCode(65 + rem) + name;
      index = Math.floor((index - 1) / 26);
    }
    return name;
  }

  function sheetXml(sheet) {
    var rows = [];
    var widths = [];

    sheet.rows.forEach(function (row, r) {
      var cells = row.map(function (value, c) {
        var ref = colName(c) + (r + 1);
        widths[c] = Math.max(widths[c] || 8, Math.min(String(value == null ? '' : value).length + 2, 46));
        var style = r === 0 ? ' s="1"' : '';
        if (typeof value === 'number' && isFinite(value)) {
          return '<c r="' + ref + '"' + style + '><v>' + value + '</v></c>';
        }
        if (value == null || value === '') return '<c r="' + ref + '"' + style + '/>';
        return '<c r="' + ref + '"' + style + ' t="inlineStr"><is><t xml:space="preserve">' +
          esc(value) + '</t></is></c>';
      }).join('');
      rows.push('<row r="' + (r + 1) + '">' + cells + '</row>');
    });

    var cols = widths.map(function (w, i) {
      return '<col min="' + (i + 1) + '" max="' + (i + 1) + '" width="' + w + '" customWidth="1"/>';
    }).join('');

    return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      (sheet.rows.length ? '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' : '') +
      (cols ? '<cols>' + cols + '</cols>' : '') +
      '<sheetData>' + rows.join('') + '</sheetData>' +
      (sheet.rows.length > 1 ? '<autoFilter ref="A1:' + colName(Math.max(0, (sheet.rows[0] || []).length - 1)) + sheet.rows.length + '"/>' : '') +
      '</worksheet>';
  }

  function safeSheetName(name, used) {
    var clean = String(name).replace(/[\\/?*\[\]:]/g, '-').slice(0, 31) || 'Sheet';
    var candidate = clean;
    var n = 2;
    while (used[candidate.toLowerCase()]) {
      var suffix = ' (' + n++ + ')';
      candidate = clean.slice(0, 31 - suffix.length) + suffix;
    }
    used[candidate.toLowerCase()] = true;
    return candidate;
  }

  function xlsx(sheets) {
    var used = {};
    var named = sheets.map(function (sheet) {
      return { name: safeSheetName(sheet.name, used), rows: sheet.rows };
    });

    var files = [
      {
        name: '[Content_Types].xml',
        data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
          '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
          '<Default Extension="xml" ContentType="application/xml"/>' +
          '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
          '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
          named.map(function (s, i) {
            return '<Override PartName="/xl/worksheets/sheet' + (i + 1) + '.xml" ' +
              'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>';
          }).join('') +
          '</Types>'
      },
      {
        name: '_rels/.rels',
        data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
          '</Relationships>'
      },
      {
        name: 'xl/workbook.xml',
        data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
          'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>' +
          named.map(function (s, i) {
            return '<sheet name="' + esc(s.name) + '" sheetId="' + (i + 1) + '" r:id="rId' + (i + 1) + '"/>';
          }).join('') +
          '</sheets></workbook>'
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          named.map(function (s, i) {
            return '<Relationship Id="rId' + (i + 1) + '" ' +
              'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" ' +
              'Target="worksheets/sheet' + (i + 1) + '.xml"/>';
          }).join('') +
          '<Relationship Id="rId' + (named.length + 1) + '" ' +
          'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
          '</Relationships>'
      },
      {
        name: 'xl/styles.xml',
        data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
          '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font>' +
          '<font><b/><sz val="11"/><name val="Calibri"/></font></fonts>' +
          '<fills count="2"><fill><patternFill patternType="none"/></fill>' +
          '<fill><patternFill patternType="gray125"/></fill></fills>' +
          '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
          '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
          '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
          '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>' +
          '</styleSheet>'
      }
    ];

    named.forEach(function (sheet, i) {
      files.push({ name: 'xl/worksheets/sheet' + (i + 1) + '.xml', data: sheetXml(sheet) });
    });

    return zip(files);
  }

  /* -------------------------------------------------------------------- csv */

  function csv(rows, delimiter) {
    delimiter = delimiter || ',';
    var needsQuote = new RegExp('["\\n\\r' + delimiter.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ']');
    return rows.map(function (row) {
      return row.map(function (value) {
        if (value == null) return '';
        var s = String(value);
        // Stop spreadsheets from evaluating a value that starts like a formula.
        if (/^[=+\-@\t\r]/.test(s) && isNaN(Number(s))) s = "'" + s;
        return needsQuote.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
      }).join(delimiter);
    }).join('\r\n');
  }

  /* -------------------------------------------------------------- plaintext */

  // Fixed-width columns so the output stays readable pasted into an email or
  // a message, which is the usual reason for wanting plaintext at all.
  function text(sections) {
    var out = [];
    sections.forEach(function (section, index) {
      if (index) out.push('');
      if (section.title) {
        out.push(section.title);
        out.push(''.padEnd(section.title.length, '='));
      }
      (section.notes || []).forEach(function (note) { out.push(note); });
      if (section.notes && section.notes.length) out.push('');

      var rows = section.rows || [];
      if (!rows.length) { out.push('(no data)'); return; }

      var widths = [];
      rows.forEach(function (row) {
        row.forEach(function (value, i) {
          widths[i] = Math.max(widths[i] || 0, String(value == null ? '' : value).length);
        });
      });

      var numericColumn = widths.map(function (_, i) {
        return rows.slice(1).every(function (row) {
          var v = row[i];
          return v == null || v === '' || typeof v === 'number';
        });
      });

      var format = function (row) {
        return row.map(function (value, i) {
          var s = String(value == null ? '' : value);
          return numericColumn[i] ? s.padStart(widths[i]) : s.padEnd(widths[i]);
        }).join('  ').replace(/\s+$/, '');
      };

      out.push(format(rows[0]));
      out.push(widths.map(function (w) { return ''.padEnd(w, '-'); }).join('  '));
      rows.slice(1).forEach(function (row) { out.push(format(row)); });
    });
    return out.join('\n') + '\n';
  }

  /* --------------------------------------------------------------- download */

  function download(blobOrString, filename, mime) {
    // Excel needs a BOM to read UTF-8 CSV correctly; plaintext is better without.
    var isCsv = /csv|tab-separated/.test(mime || '');
    var blob = blobOrString instanceof Blob
      ? blobOrString
      : new Blob([(isCsv ? '﻿' : '') + blobOrString], { type: mime || 'text/plain;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
  }

  return { xlsx: xlsx, csv: csv, text: text, download: download, zip: zip };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = GCExport;
