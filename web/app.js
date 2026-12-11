(function () {
  'use strict';

  var $ = function (sel) { return document.querySelector(sel); };

  var state = { blocks: [] };
  var submitLock = false;

  var blocksEl = $('#blocks');
  var emptyEl = $('#empty');
  var hintEl = $('#hint');
  var submitEl = $('#submit');
  var resultEl = $('#result');
  var titleEl = $('#title');

  /* ---------------------------- 基础工具 ---------------------------- */

  function setHint(text, warn) {
    hintEl.textContent = text || '';
    hintEl.className = 'hint' + (warn ? ' warn' : '');
  }

  function postJSON(url, data) {
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data)
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (body) {
        if (!r.ok && !body.error) body.error = '请求失败（' + r.status + '）';
        return body;
      });
    });
  }

  function guessType(name) {
    var ext = (name.split('.').pop() || '').toLowerCase();
    if (ext === 'mp4') return 'video/mp4';
    if (ext === 'mov') return 'video/quicktime';
    if (ext === 'webm') return 'video/webm';
    if (ext === 'png') return 'image/png';
    if (ext === 'webp') return 'image/webp';
    if (ext === 'gif') return 'image/gif';
    if (ext === 'heic') return 'image/heic';
    return 'image/jpeg';
  }

  /* ---------------------------- 上传 ---------------------------- */

  var CHUNK = 20 * 1024 * 1024; // 20MB 一片

  function putBlob(url, blob, onProgress) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      xhr.open('PUT', url, true);
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.upload.onprogress = function (e) {
        if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total);
      };
      xhr.onload = function () {
        var body = {};
        try { body = JSON.parse(xhr.responseText || '{}'); } catch (e) {}
        if (xhr.status >= 200 && xhr.status < 300 && !body.error) resolve(body);
        else reject(new Error(body.error || ('上传失败（' + xhr.status + '）')));
      };
      xhr.onerror = function () { reject(new Error('上传失败，请检查网络')); };
      xhr.ontimeout = function () { reject(new Error('上传超时')); };
      xhr.send(blob);
    });
  }

  function paintProgress(block, percent) {
    block.percent = Math.max(1, Math.min(100, Math.round(percent)));
    if (block.barEl) block.barEl.style.width = block.percent + '%';
    if (block.labelEl) {
      block.labelEl.textContent =
        (block.type === 'video' ? '🎬 ' : '') + block.name + ' · ' + block.percent + '%';
    }
  }

  /**
   * 分片上传：切片 → 逐片 PUT → 合并。
   * 500MB 的视频切成 25 片，每片 20MB，绕开单次请求的体积上限。
   */
  function uploadBlock(block, file) {
    block.status = 'uploading';
    block.percent = 0;
    block.name = file.name;

    if (block.type === 'image') {
      block.preview = URL.createObjectURL(file);
    }

    var total = file.size;
    var contentType = file.type || guessType(file.name);
    var init = null;
    var parts = [];
    var sent = 0;

    setHint('正在上传 ' + file.name + ' …');
    render();

    return postJSON('/api/up/init', {
      filename: file.name,
      contentType: contentType,
      size: total,
      partSize: CHUNK
    })
      .then(function (res) {
        if (res.error) throw new Error(res.error);
        init = res;

        var chain = Promise.resolve();
        for (var i = 0; i < res.partCount; i++) {
          (function (idx) {
            chain = chain.then(function () {
              var start = idx * res.partSize;
              var blob = file.slice(start, Math.min(start + res.partSize, total));
              var url =
                '/api/up/part?key=' + encodeURIComponent(res.key) +
                '&uploadId=' + encodeURIComponent(res.uploadId) +
                '&part=' + (idx + 1);

              return putBlob(url, blob, function (p) {
                paintProgress(block, (sent + p * blob.size) / total * 100);
              }).then(function (resp) {
                sent += blob.size;
                parts.push({ partNumber: idx + 1, etag: resp.etag });
              });
            });
          })(i);
        }
        return chain;
      })
      .then(function () {
        return postJSON('/api/up/done', {
          key: init.key,
          uploadId: init.uploadId,
          parts: parts,
          partCount: init.partCount
        });
      })
      .then(function (res) {
        if (res.error) throw new Error(res.error);
        block.url = res.publicUrl;
        block.status = 'done';
        block.percent = 100;
        if (block.barEl) block.barEl.style.width = '100%';
        setHint('');
      })
      .catch(function (err) {
        block.status = 'failed';
        block.error = err.message;
        setHint(err.message, true);
        render();
        if (init) {
          postJSON('/api/up/abort', { key: init.key, uploadId: init.uploadId });
        }
      });
  }

  /* ---------------------- PDF：所有页拼成一页长图 ---------------------- */

  var PDF_MAX_PAGES = 24;   // 超过这个页数只取前 24 页，避免长图太大
  var PDF_TARGET_W = 1240;  // A4 在这个宽度下约等于 150dpi，证书上的字看得清
  var PDF_MAX_H = 30000;    // 浏览器 canvas 高度上限约 32767，留点余量

  function pdfLib() {
    if (!window.pdfjsLib) throw new Error('PDF 组件没加载成功，刷新页面试试');
    window.pdfjsLib.GlobalWorkerOptions.workerSrc = '/vendor/pdf.worker.min.js';
    return window.pdfjsLib;
  }

  /** 每一页按同一宽度缩放，纵向首尾相接拼成一张 JPEG */
  async function pdfToLongImage(file, block) {
    var lib = pdfLib();
    var buf = await file.arrayBuffer();
    var doc = await lib.getDocument({ data: new Uint8Array(buf) }).promise;
    var count = Math.min(doc.numPages, PDF_MAX_PAGES);

    var pages = [];
    for (var i = 1; i <= count; i++) {
      var p = await doc.getPage(i);
      var vp = p.getViewport({ scale: 1 });
      pages.push({ page: p, w: vp.width, h: vp.height });
    }

    var width = PDF_TARGET_W;
    var heights = [];
    var total = 0;
    pages.forEach(function (it) {
      var h = Math.round(it.h * width / it.w);
      heights.push(h);
      total += h;
    });

    while (total > PDF_MAX_H && width > 600) {
      width = Math.max(600, Math.floor(width * 0.85));
      total = 0;
      heights = pages.map(function (it) {
        var h = Math.round(it.h * width / it.w);
        total += h;
        return h;
      });
    }

    var canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = total;
    var ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, total);

    var y = 0;
    for (var k = 0; k < pages.length; k++) {
      var tip = '正在把 PDF 转成图片：第 ' + (k + 1) + '/' + pages.length + ' 页';
      setHint(tip);
      if (block.labelEl) block.labelEl.textContent = '📄 ' + file.name + ' · ' + (k + 1) + '/' + pages.length;
      var it = pages[k];
      var view = it.page.getViewport({ scale: width / it.w });
      var tmp = document.createElement('canvas');
      tmp.width = Math.round(view.width);
      tmp.height = Math.round(view.height);
      await it.page.render({
        canvasContext: tmp.getContext('2d'),
        viewport: view,
        background: '#ffffff'
      }).promise;
      ctx.drawImage(tmp, 0, y, width, heights[k]);
      y += heights[k];
      it.page.cleanup();
      tmp.width = tmp.height = 0;
    }

    var blob = await new Promise(function (resolve, reject) {
      canvas.toBlob(function (b) {
        if (b) resolve(b);
        else reject(new Error('长图导出失败'));
      }, 'image/jpeg', 0.9);
    });
    canvas.width = canvas.height = 0;

    var name = file.name.replace(/\.pdf$/i, '') + '（全部' + pages.length + '页）.jpg';
    return new File([blob], name, { type: 'image/jpeg' });
  }

  /* ---------------------------- 渲染 ---------------------------- */

  function progressNode(block) {
    var bar = document.createElement('div');
    bar.className = 'bar';
    var inner = document.createElement('i');
    inner.style.width = (block.percent || 0) + '%';
    bar.appendChild(inner);
    block.barEl = inner;
    return bar;
  }

  function blockNode(block, index) {
    var el = document.createElement('div');
    el.className = 'block' + (block.status === 'failed' ? ' failed' : '');

    var del = document.createElement('button');
    del.type = 'button';
    del.className = 'del';
    del.textContent = '✕';
    del.title = '删除';
    del.addEventListener('click', function () {
      state.blocks.splice(index, 1);
      render();
    });
    el.appendChild(del);

    if (block.type === 'text') {
      var ta = document.createElement('textarea');
      ta.placeholder = '写点什么…';
      ta.value = block.text || '';
      ta.addEventListener('input', function () { block.text = ta.value; });
      el.appendChild(ta);
      return el;
    }

    if (block.type === 'image') {
      var img = document.createElement('img');
      img.className = 'thumb';
      img.alt = '';
      img.src = block.preview || block.url || '';
      el.appendChild(img);
      el.appendChild(progressNode(block));
      return el;
    }

    var label = document.createElement('div');
    label.className = 'fname';
    label.textContent = block.status === 'failed'
      ? '上传失败：' + (block.error || '')
      : '🎬 ' + (block.name || '视频') + (block.percent ? ' · ' + block.percent + '%' : '');
    block.labelEl = label;
    el.appendChild(label);
    el.appendChild(progressNode(block));
    return el;
  }

  function render() {
    blocksEl.innerHTML = '';
    if (!state.blocks.length) {
      blocksEl.appendChild(emptyEl);
      return;
    }
    state.blocks.forEach(function (b, i) {
      blocksEl.appendChild(blockNode(b, i));
    });
  }

  /* ---------------------------- 交互 ---------------------------- */

  document.querySelector('.adds').addEventListener('click', function (e) {
    var btn = e.target.closest('[data-add]');
    if (!btn) return;
    var kind = btn.getAttribute('data-add');

    if (kind === 'text') {
      state.blocks.push({ type: 'text', text: '' });
      render();
      var areas = blocksEl.querySelectorAll('textarea');
      if (areas.length) areas[areas.length - 1].focus();
      return;
    }
    if (kind === 'image') { $('#fileImage').click(); return; }
    if (kind === 'pdf') { $('#fileImage').click(); return; }
    if (kind === 'video') { $('#fileVideo').click(); return; }
  });

  $('#fileImage').addEventListener('change', function (e) {
    var files = Array.prototype.slice.call(e.target.files || []);
    files.forEach(function (file) {
      var isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name);

      if (isPdf) {
        var pdfBlock = { type: 'image', status: 'uploading', percent: 0, name: file.name };
        state.blocks.push(pdfBlock);
        render();
        pdfToLongImage(file, pdfBlock)
          .then(function (image) {
            pdfBlock.name = image.name;
            pdfBlock.preview = URL.createObjectURL(image);
            pdfBlock.status = 'pending';
            setHint('');
            return uploadBlock(pdfBlock, image);
          })
          .catch(function (err) {
            pdfBlock.status = 'failed';
            pdfBlock.error = err.message;
            setHint(err.message, true);
            render();
          });
        return;
      }

      var block = { type: 'image', status: 'pending', percent: 0, name: file.name };
      state.blocks.push(block);
      uploadBlock(block, file);
    });
    e.target.value = '';
  });

  $('#fileVideo').addEventListener('change', function (e) {
    var file = (e.target.files || [])[0];
    if (file) {
      var block = { type: 'video', status: 'pending', percent: 0, name: file.name };
      state.blocks.push(block);
      uploadBlock(block, file);
    }
    e.target.value = '';
  });

  function collectBlocks() {
    var out = [];
    state.blocks.forEach(function (b) {
      if (b.type === 'text') {
        var t = (b.text || '').trim();
        if (t) out.push({ type: 'text', text: t });
      } else if (b.url) {
        out.push({ type: b.type, url: b.url });
      }
    });
    return out;
  }

  /* ---------------------------- 私密口令 ---------------------------- */

  var privEl = $('#priv');
  var pinEl = $('#pin');

  privEl.addEventListener('change', function () {
    pinEl.hidden = !privEl.checked;
    if (privEl.checked) {
      pinEl.focus();
    } else {
      pinEl.value = '';
    }
  });

  submitEl.addEventListener('click', function () {
    if (submitLock) return;

    var uploading = state.blocks.some(function (b) { return b.status === 'uploading'; });
    if (uploading) { setHint('还有文件在上传，稍等一下', true); return; }

    var failed = state.blocks.some(function (b) { return b.status === 'failed'; });
    if (failed) { setHint('有文件没传成功，删掉重试一下', true); return; }

    var blocks = collectBlocks();
    if (!blocks.length) { setHint('先添加点文字、图片或视频吧', true); return; }

    var pin = '';
    if (privEl.checked) {
      pin = (pinEl.value || '').trim();
      if (!/^\d{4,8}$/.test(pin)) { setHint('口令要 4-8 位数字', true); return; }
    }

    submitLock = true;
    submitEl.disabled = true;
    submitEl.textContent = '生成中…';
    setHint('');

    postJSON('/api/page', { title: titleEl.value.trim(), blocks: blocks, pin: pin })
      .then(function (res) {
        if (res.error) throw new Error(res.error);
        showResult(res.url, res.locked);
      })
      .catch(function (err) {
        setHint(err.message, true);
      })
      .then(function () {
        submitLock = false;
        submitEl.disabled = false;
        submitEl.textContent = '生成二维码';
      });
  });

  /* ---------------------------- 二维码 ---------------------------- */

  function drawQr(text) {
    var canvas = $('#qr');
    var cssSize = canvas.clientWidth || 260;
    var dpr = Math.min(window.devicePixelRatio || 1, 3);
    var px = Math.round(cssSize * dpr);
    if (px > 1000) px = 1000;

    var qr = qrcode(0, 'M');
    qr.addData(text);
    qr.make();

    var count = qr.getModuleCount();
    var quiet = 4;
    var ms = Math.floor(px / (count + quiet * 2));
    if (ms < 1) ms = 1;
    var total = (count + quiet * 2) * ms;
    var offset = Math.max(0, Math.floor((px - total) / 2));

    canvas.width = px;
    canvas.height = px;

    var ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, px, px);
    ctx.fillStyle = '#111111';

    for (var r = 0; r < count; r++) {
      for (var c = 0; c < count; c++) {
        if (!qr.isDark(r, c)) continue;
        ctx.fillRect(offset + (c + quiet) * ms, offset + (r + quiet) * ms, ms, ms);
      }
    }
    return count;
  }

  function showResult(url, locked) {
    var count = drawQr(url);
    $('#url').textContent = url;
    $('#qrinfo').textContent =
      count + '×' + count + ' 模块 · ' + url.length + ' 字符 · 版本 ' + ((count - 17) / 4) +
      (locked ? ' · 🔒 已加口令' : '');
    $('#preview').href = url;
    resultEl.hidden = false;
    resultEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  $('#copy').addEventListener('click', function () {
    var text = $('#url').textContent;
    var done = function () { setHint('链接已复制'); };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, fallback);
    } else {
      fallback();
    }
    function fallback() {
      var ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); done(); } catch (e) { setHint('复制失败，手动选中复制吧', true); }
      document.body.removeChild(ta);
    }
  });

  $('#download').addEventListener('click', function () {
    var canvas = $('#qr');
    var a = document.createElement('a');
    a.download = 'qrcode.png';
    a.href = canvas.toDataURL('image/png');
    a.click();
  });

  render();
})();