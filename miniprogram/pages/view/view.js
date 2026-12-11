const api = require('../../utils/api.js');

Page({
  data: {
    status: 'idle', // idle | loading | locked | done | error
    page: null,
    error: '',
    pageId: '',
    pin: '',
    pinError: '',
    unlocking: false,
  },

  onLoad(options) {
    if (options && options.id) {
      this.setData({ pageId: options.id });
      this.load(options.id);
    }
  },

  onShareAppMessage() {
    const p = this.data.page;
    return {
      title: p ? p.title : '扫码即看',
      path: '/pages/view/view' + (this.data.pageId ? '?id=' + this.data.pageId : ''),
    };
  },

  scan() {
    wx.scanCode({
      scanType: ['qrCode'],
      onlyFromCamera: false,
      success: (res) => {
        const id = api.extractId(res.result);
        if (!id) {
          wx.showModal({
            title: '不是有效的内容码',
            content: '这个二维码里不是本程序生成的内容地址。',
            showCancel: false,
          });
          return;
        }
        this.setData({ pageId: id });
        this.load(id);
      },
      fail: (e) => {
        const msg = (e && e.errMsg) || '';
        if (msg.indexOf('cancel') > -1) return;
        wx.showToast({ title: '没识别到二维码', icon: 'none' });
      },
    });
  },

  load(id) {
    this.setData({ status: 'loading', error: '', pin: '', pinError: '' });
    api
      .getPage(id)
      .then((page) => {
        // 私密内容：接口只回 locked，正文要输对口令才下发
        if (page.locked) {
          this.setData({ status: 'locked', page: null });
          return;
        }
        this.setData({ status: 'done', page });
      })
      .catch((err) => {
        this.setData({ status: 'error', error: err.message });
      });
  },

  onPinInput(e) {
    this.setData({ pin: e.detail.value, pinError: '' });
  },

  unlock() {
    if (this.data.unlocking) return;
    const pin = (this.data.pin || '').trim();
    if (!/^\d{4,8}$/.test(pin)) {
      this.setData({ pinError: '口令是 4-8 位数字' });
      return;
    }
    this.setData({ unlocking: true, pinError: '' });
    api
      .unlockPage(this.data.pageId, pin)
      .then((page) => {
        this.setData({ status: 'done', page, unlocking: false, pin: '' });
      })
      .catch((err) => {
        this.setData({ unlocking: false, pinError: err.message });
      });
  },

  retry() {
    if (this.data.pageId) this.load(this.data.pageId);
    else this.scan();
  },

  previewImage(e) {
    const url = e.currentTarget.dataset.url;
    if (!url) return;
    // 把所有图片一起传进去，放大后可以左右滑动切换，双指可缩放
    const urls = ((this.data.page && this.data.page.blocks) || [])
      .filter((b) => b.type === 'image')
      .map((b) => b.url);
    wx.previewImage({ urls: urls.length ? urls : [url], current: url });
  },

  copyLink() {
    if (!this.data.pageId) return;
    wx.setClipboardData({ data: api.BASE_URL + '/p/' + this.data.pageId });
  },
});