/**
 * 粘贴时插图还是按 HTML 粘贴（web/src/lib/inlineImage.ts）
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { pastedImages } from '../src/lib/inlineImage.ts';

const png = { type: 'image/png' };
const pdf = { type: 'application/pdf' };

const EXCEL = `<html xmlns:x="urn:schemas-microsoft-com:office:excel"><head><meta name=Generator content="Microsoft Excel 15">
<style><!--table {mso-displayed-decimal-separator:"\\.";} td {color:black;}--></style></head>
<body link="#0563C1"><table border=0 cellpadding=0><!--StartFragment--><tr height=21><td>报价</td><td align=right>120</td></tr><!--EndFragment--></table></body></html>`;

describe('pastedImages', () => {
  test('Excel 复制的单元格带一张预览图：保留表格，不插图', () => {
    assert.deepEqual(pastedImages([png], EXCEL), []);
    assert.deepEqual(pastedImages([png], '<table><tr><td></td><td>&nbsp;</td></tr></table>'), [], '空单元格也按表格');
  });

  test('Word 复制的文字带一张预览图：保留文字', () => {
    assert.deepEqual(pastedImages([png], '<style>p{margin:0}</style><p class=MsoNormal>你好<o:p></o:p></p>'), []);
  });

  test('截图没有 HTML：插入图片', () => {
    assert.deepEqual(pastedImages([png], ''), [png]);
  });

  test('浏览器「复制图片」的 HTML 只有 <img>：插入图片', () => {
    assert.deepEqual(pastedImages([png], '<meta charset=\'utf-8\'><img src="https://example.com/a.png" alt="a > b"/>'), [png]);
    assert.deepEqual(pastedImages([png], '<html><head><title>x</title></head><body>\n<!--StartFragment--><a href="https://example.com"><img src="a.png"></a><!--EndFragment-->&nbsp;\n</body></html>'), [png]);
    // Word 里只复制一张图：条件注释和样式不算内容
    assert.deepEqual(
      pastedImages([png], '<head><style>p{}</style></head><p class=MsoNormal><!--[if gte vml 1]><v:shape>x</v:shape><![endif]--><![if !vml]><img src="file:///clip.png"><![endif]><o:p></o:p></p>'),
      [png],
    );
  });

  test('不是图片的文件不管', () => {
    assert.deepEqual(pastedImages([pdf], ''), []);
    assert.deepEqual(pastedImages([pdf, png], ''), [png]);
    assert.deepEqual(pastedImages([], EXCEL), []);
  });
});
