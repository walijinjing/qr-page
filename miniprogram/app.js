const api = require('./utils/api.js');

App({
  globalData: {
    version: '1.0.0',
    openid: '',
  },

  onLaunch() {
    // 静默登录：先拿会话令牌，后面打开"只有本人能看"的页面才有身份
    api
      .wxLogin()
      .then((res) => {
        this.globalData.openid = res.openid;
      })
      .catch(() => {
        // 登录失败不打断使用，口令页照常能看
      });
  },
});