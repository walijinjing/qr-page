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
    if (kind === 'video') { $('#fileVideo').click(); return; }
  });

  $('#fileImage').addEventListener('change', function (e) {
    var files = Array.prototype.slice.call(e.target.files || []);
    files.forEach(function (file) {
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

  submitEl.addEventListener('click', function () {
    if (submitLock) return;

    var uploading = state.blocks.some(function (b) { return b.status === 'uploading'; });
    if (uploading) { setHint('还有文件在上传，稍等一下', true); return; }

    var failed = state.blocks.some(function (b) { return b.status === 'failed'; });
    if (failed) { setHint('有文件没传成功，删掉重试一下', true); return; }

    var blocks = collectBlocks();
    if (!blocks.length) { setHint('先添加点文字、图片或视频吧', true); return; }

    submitLock = true;
    submitEl.disabled = true;
    submitEl.textContent = '生成中…';
    setHint('');

    postJSON('/api/page', { title: titleEl.value.trim(), blocks: blocks })
      .then(function (res) {
        if (res.error) throw new Error(res.error);
        showResult(res.url);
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

  function showResult(url) {
    var count = drawQr(url);
    $('#url').textContent = url;
    $('#qrinfo').textContent =
      count + '×' + count + ' 模块 · ' + url.length + ' 字符 · 版本 ' + ((count - 17) / 4);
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