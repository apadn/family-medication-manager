/**
 * 扫码模块：封装 html5-qrcode，支持条形码与二维码（追溯码）。
 */
const Scanner = (() => {
  let html5Qr = null;
  let scanning = false;

  function supported() {
    return typeof Html5Qrcode !== "undefined";
  }

  async function start(elementId, onResult, onError) {
    if (!supported()) {
      onError && onError("扫码组件未加载，请检查网络后刷新页面");
      return false;
    }
    if (scanning) return true;
    html5Qr = html5Qr || new Html5Qrcode(elementId, { verbose: false });
    const config = {
      fps: 10,
      qrbox: (w, h) => {
        const min = Math.min(w, h);
        const size = Math.floor(min * 0.7);
        return { width: size, height: Math.floor(size * 0.9) };
      },
      formatsToSupport: undefined, // 交给库自动识别常见一维/二维码
    };
    try {
      await html5Qr.start(
        { facingMode: "environment" }, // 优先后置摄像头
        config,
        (decodedText) => {
          onResult && onResult(decodedText.trim());
        },
        () => {} // 解码失败静默
      );
      scanning = true;
      return true;
    } catch (err) {
      onError && onError("无法打开摄像头：" + (err && err.message ? err.message : err));
      return false;
    }
  }

  async function stop() {
    if (!html5Qr || !scanning) {
      scanning = false;
      return;
    }
    try {
      await html5Qr.stop();
      await html5Qr.clear();
    } catch (e) {
      /* ignore */
    }
    scanning = false;
  }

  return { start, stop, supported };
})();
