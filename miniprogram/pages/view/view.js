const api = require('../../utils/api.js');

Page({
  data: {
    status: 'idle', // idle | loading | done | error
    page: null,
    error: '',
    pageId: '',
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
    this.setData({ status: 'loading', error: '' });
    api
      .getPage(id)
      .then((page) => {
        this.setData({ status: 'done', page });
      })
      .catch((err) => {
        this.setData({ status: 'error', error: err.message });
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