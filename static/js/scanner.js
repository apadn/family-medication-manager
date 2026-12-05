/**
 * 扫码模块：本地化 html5-qrcode，支持条形码 / 二维码 / 追溯码。
 *
 * 浏览器只有在「安全来源」（https 或 localhost）下才允许网页调用摄像头，
 * 所以这里把环境判断、错误翻译、拍照识图、手电筒与摄像头切换统一收口。
 */
const Scanner = (() => {
  const state = {
    qr: null,
    running: false,
    torchOn: false,
    torchCapable: false,
    preferredDeviceId: "",
    lastCode: "",
    lastAt: 0,
    resultHandler: null,
    busy: false,
  };

  function libReady() {
    return typeof Html5Qrcode !== "undefined";
  }

  /** 摄像头能否使用；返回 null 表示可用，否则返回 {code, message, hint}。 */
  function cameraIssue() {
    if (!libReady()) {
      return {
        code: "library",
        message: "扫码组件未加载",
        hint: "请刷新页面重试",
      };
    }
    if (!window.isSecureContext || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      return {
        code: "insecure",
        message: "当前地址不是安全连接，浏览器禁止网页打开摄像头",
        hint: "用 https 地址访问，或在运行服务的电脑上用 localhost 打开；也可以先用「拍照 / 选图」或手动输入",
      };
    }
    return null;
  }

  function describeError(err) {
    const raw = (err && (err.message || err.name)) ? String(err.message || err.name) : String(err || "");
    const text = raw || "未知错误";
    if (/Camera streaming not supported|mediaDevices/i.test(text)) {
      return { code: "insecure", message: "当前地址不是安全连接，浏览器禁止网页打开摄像头", hint: "改用 https 访问，或在运行服务的电脑上用 localhost 打开" };
    }
    if (/NotAllowedError|Permission|denied/i.test(text)) {
      return { code: "denied", message: "摄像头权限被拒绝", hint: "点地址栏左侧的图标，把摄像头权限改为「允许」后重试" };
    }
    if (/NotFoundError|Requested device not found|no camera/i.test(text)) {
      return { code: "missing", message: "没有检测到可用摄像头", hint: "接上摄像头，或改用「拍照 / 选图」与手动输入" };
    }
    if (/NotReadableError|TrackStartError|in use/i.test(text)) {
      return { code: "busy", message: "摄像头被其他程序占用", hint: "关掉正在使用摄像头的应用后重试" };
    }
    if (/OverconstrainedError|ConstraintNotSatisfied/i.test(text)) {
      return { code: "constraint", message: "摄像头的分辨率不支持", hint: "换一个摄像头再试" };
    }
    return { code: "unknown", message: "无法打开摄像头：" + text, hint: "可改用「拍照 / 选图」或手动输入" };
  }

  function emitResult(code) {
    const now = Date.now();
    if (code === state.lastCode && now - state.lastAt < 1600) return;
    state.lastCode = code;
    state.lastAt = now;
    if (typeof navigator !== "undefined" && navigator.vibrate) {
      try { navigator.vibrate(30); } catch (e) { /* ignore */ }
    }
    state.resultHandler && state.resultHandler(code);
  }

  async function instantiate() {
    if (!state.qr) {
      state.qr = new Html5Qrcode("reader", {
        verbose: false,
        experimentalFeatures: { useBarCodeDetectorIfSupported: true },
      });
    }
    return state.qr;
  }

  /** 启动实时扫码。opts: {onResult, onError, onState} */
  async function start(opts = {}) {
    const onError = opts.onError || (() => {});
    const onState = opts.onState || (() => {});
    state.resultHandler = opts.onResult || null;

    if (state.running || state.busy) return true;
    const issue = cameraIssue();
    if (issue) {
      onError(issue);
      return false;
    }

    state.busy = true;
    onState("starting");
    const config = {
      fps: 10,
      aspectRatio: 1.333,
      disableFlip: false,
      videoConstraints: { width: { ideal: 1280 }, height: { ideal: 720 } },
    };

    const sources = [];
    if (state.preferredDeviceId) sources.push({ deviceId: { exact: state.preferredDeviceId } });
    sources.push({ facingMode: "environment" }, { facingMode: "user" }, true);

    let lastErr = null;
    for (const source of sources) {
      try {
        const qr = await instantiate();
        await qr.start(source, config, emitResult, () => {});
        state.running = true;
        state.busy = false;
        try {
          const track = qr.getRunningTrackSettings ? qr.getRunningTrackSettings() : null;
          if (track && track.deviceId) state.preferredDeviceId = track.deviceId;
        } catch (e) { /* ignore */ }
        await refreshTorchCapability();
        onState("running");
        return true;
      } catch (err) {
        lastErr = err;
        try { await state.qr.clear(); } catch (e) { /* ignore */ }
      }
    }

    state.busy = false;
    onState("error");
    onError(describeError(lastErr));
    return false;
  }

  async function stop() {
    state.resultHandler = null;
    state.torchOn = false;
    if (!state.qr || !state.running) {
      state.running = false;
      return;
    }
    try {
      await state.qr.stop();
    } catch (e) { /* ignore */ }
    try { await state.qr.clear(); } catch (e) { /* ignore */ }
    state.running = false;
  }

  async function refreshTorchCapability() {
    state.torchCapable = false;
    if (!state.qr || !state.running) return;
    try {
      const caps = state.qr.getRunningTrackCapabilities ? state.qr.getRunningTrackCapabilities() : {};
      state.torchCapable = !!(caps && caps.torch);
    } catch (e) { /* ignore */ }
  }

  function hasTorch() {
    return state.torchCapable;
  }

  async function toggleTorch() {
    if (!state.running || !state.qr) return { ok: false, on: false };
    const next = !state.torchOn;
    try {
      await state.qr.applyVideoConstraints({ advanced: [{ torch: next }] });
      state.torchOn = next;
      return { ok: true, on: next };
    } catch (e) {
      state.torchCapable = false;
      return { ok: false, on: state.torchOn };
    }
  }

  /** 切换摄像头（多摄像头设备），返回是否切换成功。 */
  async function switchCamera() {
    if (!state.running || !state.qr) return false;
    const handler = state.resultHandler;
    try {
      const devices = await Html5Qrcode.getCameras();
      if (!devices || devices.length < 2) return false;
      let current = "";
      try {
        const track = state.qr.getRunningTrackSettings ? state.qr.getRunningTrackSettings() : null;
        current = (track && track.deviceId) || state.preferredDeviceId || "";
      } catch (e) { /* ignore */ }
      let index = devices.findIndex((d) => d.id === current);
      index = (index + 1) % devices.length;
      state.preferredDeviceId = devices[index].id;
      await stop();
      return await start({ onResult: handler });
    } catch (e) {
      return false;
    }
  }

  /** 从拍照/相册的图片里识别，适用于没有摄像头权限的场景。 */
  async function scanImage(file) {
    if (!libReady()) return { ok: false, message: "扫码组件未加载" };
    if (!file) return { ok: false, message: "没有选择图片" };
    const holder = document.createElement("div");
    holder.id = "scanFileHolder";
    holder.style.display = "none";
    document.body.appendChild(holder);
    let decoder = null;
    try {
      decoder = new Html5Qrcode("scanFileHolder", { verbose: false });
      const result = decoder.scanFileV2
        ? await decoder.scanFileV2(file, false)
        : { decodedText: await decoder.scanFile(file, false) };
      const text = (result && (result.decodedText || result)) || "";
      return { ok: !!text, message: text };
    } catch (err) {
      return { ok: false, message: "没识别出码，换个角度重拍一张试试" };
    } finally {
      try {
        if (decoder && decoder.clear) await decoder.clear();
      } catch (e) { /* ignore */ }
      holder.remove();
    }
  }

  return { start, stop, scanImage, toggleTorch, hasTorch, switchCamera, cameraIssue, libReady };
})();
