/**
 * 扫码模块：自己管理摄像头与取帧循环，不再依赖 html5-qrcode 的实时扫描。
 *
 * 原因：库自带的实时扫描把整帧降采样后送解码，条码在画面里占比一小条时
 * 经常解不出来（拍照识别却没问题，因为照片是原分辨率）。这里改成从视频里
 * 裁出取景框那一条再解码，条码像素更密，命中率明显更高。
 * 优先用浏览器原生 BarcodeDetector（快），不支持时回落到库内置的 ZXing。
 */
const Scanner = (() => {
  const state = {
    stream: null,
    video: null,
    canvas: null,
    ctx: null,
    decoder: null,
    loopId: 0,
    running: false,
    torchOn: false,
    torchCapable: false,
    preferredDeviceId: "",
    resultHandler: null,
    lastCode: "",
    lastAt: 0,
    detector: null,
    detectorBroken: false,
  };

  const NATIVE_FORMATS = [
    "ean_13", "ean_8", "upc_a", "upc_e",
    "code_128", "code_39", "code_93", "itf", "codabar",
    "qr_code", "data_matrix", "pdf417", "aztec",
  ];

  function libReady() {
    return typeof Html5Qrcode !== "undefined";
  }

  /** 摄像头能否使用；返回 null 表示可用，否则返回 {code, message, hint}。 */
  function cameraIssue() {
    if (!libReady()) {
      return { code: "library", message: "扫码组件未加载", hint: "请刷新页面重试" };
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
    if (/NotFoundError|DevicesNotFound|Requested device not found|no camera/i.test(text)) {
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

  /** 命中去重后交给上层，返回是否真正发出。 */
  function emitResult(code) {
    const now = Date.now();
    if (code === state.lastCode && now - state.lastAt < 1200) return false;
    state.lastCode = code;
    state.lastAt = now;
    if (typeof navigator !== "undefined" && navigator.vibrate) {
      try { navigator.vibrate(35); } catch (e) { /* ignore */ }
    }
    if (state.resultHandler) state.resultHandler(code);
    return true;
  }

  /** 解码用的隐藏容器，ZXing 需要一个挂载点。 */
  function ensureDecoder() {
    if (state.decoder) return state.decoder;
    let holder = document.getElementById("scanDecoder");
    if (!holder) {
      holder = document.createElement("div");
      holder.id = "scanDecoder";
      holder.style.cssText = "position:fixed;left:-9999px;top:0;width:1px;height:1px;overflow:hidden";
      document.body.appendChild(holder);
    }
    const opts = { verbose: false };
    const F = typeof Html5QrcodeSupportedFormats !== "undefined" ? Html5QrcodeSupportedFormats : null;
    if (F) {
      opts.formatsToSupport = [
        F.EAN_13, F.EAN_8, F.UPC_A, F.UPC_E,
        F.CODE_128, F.CODE_39, F.CODE_93, F.ITF, F.CODABAR,
        F.QR_CODE, F.DATA_MATRIX, F.PDF_417,
      ].filter((v) => v !== undefined);
    }
    state.decoder = new Html5Qrcode("scanDecoder", opts);
    return state.decoder;
  }

  /** 原生 BarcodeDetector 不可用时返回 null，之后都用 ZXing。 */
  function ensureNativeDetector() {
    if (state.detector) return state.detector;
    if (state.detectorBroken) return null;
    if (typeof window.BarcodeDetector === "undefined") {
      state.detectorBroken = true;
      return null;
    }
    try {
      state.detector = new window.BarcodeDetector({ formats: NATIVE_FORMATS });
    } catch (e) {
      try {
        state.detector = new window.BarcodeDetector();
      } catch (e2) {
        state.detector = null;
        state.detectorBroken = true;
      }
    }
    return state.detector;
  }

  /**
   * 从视频里裁出取景框对应的一条，转成 canvas。
   * 取景框是舞台的 84% 宽 × 46% 高，约 2.4:1，条码正好落在里面。
   */
  function grabFrame() {
    const video = state.video;
    if (!video || !video.videoWidth || !video.videoHeight) return null;
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    const ratio = 2.4;
    let cw = Math.round(vw * 0.9);
    let ch = Math.round(cw / ratio);
    if (ch > vh * 0.92) {
      ch = Math.round(vh * 0.92);
      cw = Math.round(ch * ratio);
    }
    const sx = Math.round((vw - cw) / 2);
    const sy = Math.round((vh - ch) / 2);
    // 超过 1280 宽对解码没帮助，反而拖慢每帧耗时
    const scale = Math.min(1, 1280 / cw);
    const canvas = state.canvas;
    if (!canvas) return null;
    canvas.width = Math.max(1, Math.round(cw * scale));
    canvas.height = Math.max(1, Math.round(ch * scale));
    try {
      state.ctx.drawImage(video, sx, sy, cw, ch, 0, 0, canvas.width, canvas.height);
    } catch (e) {
      return null;
    }
    return canvas;
  }

  function canvasToBlob(canvas) {
    return new Promise((resolve) => {
      try {
        canvas.toBlob(resolve, "image/jpeg", 0.92);
      } catch (e) {
        resolve(null);
      }
    });
  }

  async function decodeFrame(canvas) {
    const native = ensureNativeDetector();
    if (native) {
      try {
        const found = await native.detect(canvas);
        if (found && found.length) {
          const value = String(found[0].rawValue || "").trim();
          if (value) return value;
        }
        // 原生检测器正常但没结果，说明这一帧确实没有码
        return "";
      } catch (e) {
        // 某台设备上检测器存在却解不了，退回 ZXing
        state.detector = null;
        state.detectorBroken = true;
      }
    }
    const blob = await canvasToBlob(canvas);
    if (!blob) return "";
    // scanFile 只认 File，直接传 Blob 会抛 "imageFile argument is mandatory"
    const file = typeof File === "function"
      ? new File([blob], "frame.jpg", { type: "image/jpeg" })
      : blob;
    try {
      const decoder = ensureDecoder();
      const text = await decoder.scanFile(file, false);
      return String(text || "").trim();
    } catch (e) {
      return "";
    }
  }

  async function loop() {
    if (!state.running) return;
    state.loopId = 0;
    const started = performance.now();
    let hit = false;
    try {
      const canvas = grabFrame();
      if (canvas) {
        const code = await decodeFrame(canvas);
        if (code) hit = emitResult(code);
      }
    } catch (e) {
      // 单帧失败不影响循环
    }
    if (!state.running) return;
    const native = !!state.detector;
    const budget = native ? 90 : 170;
    const wait = Math.max(50, budget - (performance.now() - started));
    state.loopId = setTimeout(loop, hit ? budget : wait);
  }

  async function attach(stream) {
    const host = document.getElementById("reader");
    host.innerHTML = "";
    const video = document.createElement("video");
    video.autoplay = true;
    video.muted = true;
    video.setAttribute("playsinline", "true");
    video.setAttribute("muted", "");
    video.srcObject = stream;
    host.appendChild(video);

    state.stream = stream;
    state.video = video;
    try { await video.play(); } catch (e) { /* 自动播放被拦时靠后续点击恢复 */ }

    if (!video.videoWidth) {
      await new Promise((resolve) => {
        const done = () => { clearTimeout(timer); resolve(); };
        const timer = setTimeout(done, 1500);
        video.addEventListener("loadedmetadata", done, { once: true });
      });
    }

    if (!state.canvas) {
      state.canvas = document.createElement("canvas");
      state.ctx = state.canvas.getContext("2d", { alpha: false });
    }

    try {
      const track = stream.getVideoTracks()[0];
      const settings = track.getSettings ? track.getSettings() : {};
      if (settings.deviceId) state.preferredDeviceId = settings.deviceId;
      const caps = track.getCapabilities ? track.getCapabilities() : {};
      state.torchCapable = !!(caps && caps.torch);
    } catch (e) {
      state.torchCapable = false;
    }

    state.running = true;
    state.detectorBroken = false;
    state.lastCode = "";
    state.lastAt = 0;
    loop();
  }

  /** 启动实时扫码。opts: {onResult, onError, onState} */
  async function start(opts = {}) {
    const onError = opts.onError || (() => {});
    const onState = opts.onState || (() => {});
    state.resultHandler = opts.onResult || null;

    if (state.running) return true;
    const issue = cameraIssue();
    if (issue) {
      onError(issue);
      return false;
    }

    onState("starting");
    const host = document.getElementById("reader");
    if (!host) {
      onError({ code: "dom", message: "取景区域没有准备好", hint: "刷新页面后重试" });
      return false;
    }

    const camId = state.preferredDeviceId;
    const ladders = [];
    const base = camId ? { deviceId: { exact: camId } } : { facingMode: { ideal: "environment" } };
    ladders.push({ ...base, width: { ideal: 1920 }, height: { ideal: 1080 }, advanced: [{ focusMode: "continuous" }] });
    ladders.push({ ...base, width: { ideal: 1280 }, height: { ideal: 720 } });
    ladders.push(base);
    if (!camId) {
      ladders.push({ facingMode: { ideal: "user" } });
      ladders.push(true);
    }

    let lastErr = null;
    for (const video of ladders) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video });
        await attach(stream);
        onState("running");
        return true;
      } catch (err) {
        lastErr = err;
      }
    }

    onState("error");
    onError(describeError(lastErr));
    return false;
  }

  async function stop() {
    state.running = false;
    state.resultHandler = null;
    if (state.loopId) {
      clearTimeout(state.loopId);
      state.loopId = 0;
    }
    if (state.decoder) {
      try { await state.decoder.clear(); } catch (e) { /* ignore */ }
      state.decoder = null;
    }
    if (state.stream) {
      state.stream.getTracks().forEach((t) => { try { t.stop(); } catch (e) { /* ignore */ } });
      state.stream = null;
    }
    if (state.video) {
      state.video.srcObject = null;
      state.video = null;
    }
    const host = document.getElementById("reader");
    if (host) host.innerHTML = "";
    state.torchOn = false;
  }

  /** 抓一张当前画面，用于识别成功后定格显示（按整帧比例，保持真实取景）。 */
  function snapshot() {
    const video = state.video;
    if (!video || !video.videoWidth) return "";
    try {
      const width = Math.min(960, video.videoWidth);
      const height = Math.round(video.videoHeight * (width / video.videoWidth));
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      canvas.getContext("2d").drawImage(video, 0, 0, width, height);
      return canvas.toDataURL("image/jpeg", 0.8);
    } catch (e) {
      return "";
    }
  }

  function hasTorch() {
    return state.torchCapable;
  }

  async function toggleTorch() {
    if (!state.stream) return { ok: false, on: false };
    const next = !state.torchOn;
    try {
      const track = state.stream.getVideoTracks()[0];
      await track.applyConstraints({ advanced: [{ torch: next }] });
      state.torchOn = next;
      return { ok: true, on: next };
    } catch (e) {
      state.torchCapable = false;
      return { ok: false, on: state.torchOn };
    }
  }

  /** 切换摄像头（多摄像头设备），返回是否切换成功。 */
  async function switchCamera(opts = {}) {
    if (!state.running) return false;
    const prevHandler = state.resultHandler;
    try {
      const devices = await Html5Qrcode.getCameras();
      if (!devices || devices.length < 2) return false;
      let current = state.preferredDeviceId || "";
      let index = devices.findIndex((d) => d.id === current);
      index = (index + 1) % devices.length;
      state.preferredDeviceId = devices[index].id;
      await stop();
      return await start({ ...opts, onResult: opts.onResult || prevHandler });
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
    holder.style.cssText = "position:fixed;left:-9999px;top:0;width:1px;height:1px;overflow:hidden";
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
      return { ok: false, message: "这张图里没找到条码，靠近一点、把条码拍清楚再试" };
    } finally {
      try {
        if (decoder && decoder.clear) await decoder.clear();
      } catch (e) { /* ignore */ }
      holder.remove();
    }
  }

  return { start, stop, snapshot, scanImage, toggleTorch, hasTorch, switchCamera, cameraIssue, libReady };
})();
