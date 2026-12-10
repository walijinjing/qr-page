const qrcode = require('../vendor/qrcode.js');

/** 生成二维码矩阵，纠错级别默认 M（抗污损，模块数也够少） */
function makeQr(text, level) {
  const qr = qrcode(0, level || 'M');
  qr.addData(text);
  qr.make();
  return qr;
}

/** 按整数模块尺寸绘制，避免出现模糊边影响识别 */
function drawQr(ctx, qr, px) {
  const count = qr.getModuleCount();
  const QUIET = 4;
  let ms = Math.floor(px / (count + QUIET * 2));
  if (ms < 1) ms = 1;

  const total = (count + QUIET * 2) * ms;
  const offset = Math.max(0, Math.floor((px - total) / 2));

  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, px, px);
  ctx.fillStyle = '#111111';

  for (let r = 0; r < count; r++) {
    for (let c = 0; c < count; c++) {
      if (!qr.isDark(r, c)) continue;
      ctx.fillRect(
        offset + (c + QUIET) * ms,
        offset + (r + QUIET) * ms,
        ms,
        ms
      );
    }
  }
  return { moduleCount: count, moduleSize: ms };
}

module.exports = { makeQr, drawQr };