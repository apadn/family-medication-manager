/**
 * 扫码模块：自己管理摄像头，用 ZXing 直接从 canvas 像素解码。
 *
 * 之前慢的原因：每帧先把 canvas 转成 JPEG、包成 File，再交给 html5-qrcode 的
 * scanFile；它内部还要重新加载图片、再画一次 canvas 才解码。一次 100ms 以上，
 * 实际只有 3–5 帧/秒，所以要对着很久。现在直接读像素解码，单帧 3–13ms，
 * 每帧解两个区域，基本是“对上就出结果”。
 *
 * 每帧解两块：
 *   1. 取景框区域（原生分辨率，小码也够清晰）；
 *   2. 整幅画面（缩小到 1000 宽）——码没完全落在框里也能扫到。
 */
const Scanner = (() => {
  const state = {
    stream: null,
    video: null,
    regionCanvas: null,
    regionCtx: null,
    fullCanvas: null,
    fullCtx: null,
    reader: null,
    loopId: 0,
    running: false,
    torchOn: false,
    torchCapable: false,
    preferredDeviceId: "",
    resultHandler: null,
    lastCode: "",
    lastAt: 0,
    lastFrameAt: -1,
    stats: { frames: 0, hits: 0, lastMs: 0, avgMs: 0 },
  };

  // 一维药盒码为主，二维（DataMatrix 追溯码 / QR）也要支持
  const FORMATS = [
    "EAN_13", "EAN_8", "UPC_A", "UPC_E",
    "CODE_128", "CODE_39", "CODE_93", "ITF", "CODABAR",
    "QR_CODE", "DATA_MATRIX", "PDF_417",
  ];
  // 只认商品条码的那一趟：药盒上条形码与 20 位追溯码并排时，优先取前者
  const BARCODE_FORMATS = ["EAN_13", "EAN_8", "UPC_A", "UPC_E", "ITF"];

  function libReady() {
    return typeof ZXing !== "undefined";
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
    if (code === state.lastCode && now - state.lastAt < 1500) return false;
    state.lastCode = code;
    state.lastAt = now;
    state.stats.hits += 1;
    if (typeof navigator !== "undefined" && navigator.vibrate) {
      try { navigator.vibrate(35); } catch (e) { /* ignore */ }
    }
    if (state.resultHandler) state.resultHandler(code);
    return true;
  }

  function ensureReader(kind) {
    const key = kind === "barcode" ? "readerBarcode" : "reader";
    if (state[key]) return state[key];
    if (!libReady()) return null;
    const reader = new ZXing.MultiFormatReader();
    const hints = new Map();
    const names = kind === "barcode" ? BARCODE_FORMATS : FORMATS;
    const formats = names.map((name) => ZXing.BarcodeFormat[name]).filter((v) => v !== undefined);
    if (formats.length) hints.set(ZXing.DecodeHintType.POSSIBLE_FORMATS, formats);
    reader.setHints(hints);
    state[key] = reader;
    return reader;
  }

  /** 直接从 canvas 解一帧。解不出是常态，返回空串而不是抛错。 */
  function decodeCanvas(canvas, reader) {
    const active = reader || ensureReader();
    if (!active || !canvas.width || !canvas.height) return "";
    try {
      const source = new ZXing.HTMLCanvasElementLuminanceSource(canvas);
      const bitmap = new ZXing.BinaryBitmap(new ZXing.HybridBinarizer(source));
      const found = active.decode(bitmap);
      const text = found && found.getText ? found.getText() : "";
      return String(text || "").trim();
    } catch (e) {
      return "";
    }
  }

  /** 20 位电子监管码/追溯码：这类码只标识单盒，查不到药名。 */
  function isTraceLike(code) {
    return /^\d{16,}$/.test(code || "");
  }

  /** 把视频的一块区域画到复用的 canvas 上，宽度上限避免大图拖慢解码。 */
  function paint(target, ctx, video, sx, sy, sw, sh, maxWidth) {
    if (!target || !ctx) return null;
    const scale = Math.min(1, maxWidth / sw);
    target.width = Math.max(1, Math.round(sw * scale));
    target.height = Math.max(1, Math.round(sh * scale));
    try {
      ctx.drawImage(video, sx, sy, sw, sh, 0, 0, target.width, target.height);
    } catch (e) {
      return null;
    }
    return target;
  }

  /** 取景框附近的区域，按原生分辨率取，条码像素最密。 */
  function grabRegion() {
    const video = state.video;
    if (!video || !video.videoWidth || !video.videoHeight) return null;
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    const w = Math.round(vw * 0.86);
    const h = Math.round(vh * 0.58);
    return paint(
      state.regionCanvas, state.regionCtx, video,
      Math.round((vw - w) / 2), Math.round((vh - h) / 2), w, h, 1440
    );
  }

  /** 整幅画面，缩小解码，兜住“码压在框边上”的情况。 */
  function grabFull() {
    const video = state.video;
    if (!video || !video.videoWidth || !video.videoHeight) return null;
    return paint(
      state.fullCanvas, state.fullCtx, video,
      0, 0, video.videoWidth, video.videoHeight, 1000
    );
  }

  /** 解一帧：先框内，再整幅。整幅那趟隔帧做，省一半开销。 */
  function scanOnce() {
    const started = performance.now();
    let code = "";
    let full = null;
    const region = grabRegion();
    if (region) code = decodeCanvas(region);
    if (!code && state.stats.frames % 2 === 0) {
      full = grabFull();
      if (full) code = decodeCanvas(full);
    }
    // 药盒上条形码和 20 位追溯码常常并排，解到追溯码时再找一次商品条码：
    // 只有商品条码带得出药名。
    if (code && isTraceLike(code)) {
      let bar = region ? decodeCanvas(region, ensureReader("barcode")) : "";
      if (!bar) {
        if (!full) full = grabFull();
        bar = full ? decodeCanvas(full, ensureReader("barcode")) : "";
      }
      if (bar && /^\d{8,14}$/.test(bar)) code = bar;
    }
    const cost = performance.now() - started;
    state.stats.frames += 1;
    state.stats.lastMs = Math.round(cost);
    state.stats.avgMs = Math.round(
      state.stats.avgMs ? state.stats.avgMs * 0.8 + cost * 0.2 : cost
    );
    return code;
  }

  function schedule(delay) {
    if (!state.running) return;
    state.loopId = setTimeout(loop, delay);
  }

  function loop() {
    state.loopId = 0;
    if (!state.running) return;
    const video = state.video;
    if (!video || video.readyState < 2) {
      schedule(40);
      return;
    }
    // 摄像头没出新的帧就不重复解，省电也省 CPU
    if (video.currentTime === state.lastFrameAt) {
      schedule(12);
      return;
    }
    state.lastFrameAt = video.currentTime;

    const started = performance.now();
    let code = "";
    try {
      code = scanOnce();
    } catch (e) {
      code = "";
    }
    if (code) {
      const sent = emitResult(code);
      // 已经交给上层查询了，等界面切走；没发出去（重复码）就继续扫
      schedule(sent ? 120 : 33);
      return;
    }
    // 单帧约 4–10ms，这里压到 33ms 一次，既够快又不把 CPU 跑满
    schedule(Math.max(0, 33 - (performance.now() - started)));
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

    if (!state.regionCanvas) {
      state.regionCanvas = document.createElement("canvas");
      state.regionCtx = state.regionCanvas.getContext("2d", { alpha: false, willReadFrequently: true });
      state.fullCanvas = document.createElement("canvas");
      state.fullCtx = state.fullCanvas.getContext("2d", { alpha: false, willReadFrequently: true });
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
    state.lastCode = "";
    state.lastAt = 0;
    state.lastFrameAt = -1;
    state.stats = { frames: 0, hits: 0, lastMs: 0, avgMs: 0 };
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
    // 分辨率越高，小码的像素越密。解码只取 1440 宽的裁剪区，所以高分辨率不多花解码时间。
    ladders.push({ ...base, width: { ideal: 3840 }, height: { ideal: 2160 }, advanced: [{ focusMode: "continuous" }] });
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
      const devices = (await navigator.mediaDevices.enumerateDevices())
        .filter((d) => d.kind === "videoinput" && d.deviceId);
      if (devices.length < 2) return false;
      let index = devices.findIndex((d) => d.deviceId === state.preferredDeviceId);
      index = (index + 1) % devices.length;
      state.preferredDeviceId = devices[index].deviceId;
      await stop();
      return await start({ ...opts, onResult: opts.onResult || prevHandler });
    } catch (e) {
      return false;
    }
  }

  function loadImage(src) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => resolve(null);
      img.src = src;
    });
  }

  function drawToCanvas(img, maxWidth, rotate) {
    const scale = Math.min(1, maxWidth / img.naturalWidth);
    const w = Math.round(img.naturalWidth * scale);
    const h = Math.round(img.naturalHeight * scale);
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d", { alpha: false, willReadFrequently: true });
    if (rotate) {
      canvas.width = h;
      canvas.height = w;
      ctx.translate(h / 2, w / 2);
      ctx.rotate(Math.PI / 2);
      ctx.drawImage(img, -w / 2, -h / 2, w, h);
    } else {
      canvas.width = w;
      canvas.height = h;
      ctx.drawImage(img, 0, 0, w, h);
    }
    return canvas;
  }

  /** 从拍照/相册的图片里识别，适用于没有摄像头权限的场景。 */
  async function scanImage(file) {
    if (!file) return { ok: false, message: "没有选择图片" };
    const url = URL.createObjectURL(file);
    const img = await loadImage(url);
    URL.revokeObjectURL(url);
    if (!img) return { ok: false, message: "这张图读不出来，换一张试试" };

    // 先自己解（快，且能试横向 / 竖着拍的情况）
    for (const rotate of [false, true]) {
      const canvas = drawToCanvas(img, 2000, rotate);
      const text = decodeCanvas(canvas);
      if (text) return { ok: true, message: text };
    }

    // 再交给 html5-qrcode 兜底，它对畸变、反光的照片更宽容
    if (typeof Html5Qrcode === "undefined") {
      return { ok: false, message: "这张图里没找到条码，靠近一点、把条码拍清楚再试" };
    }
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

  /** 供排查用：当前帧耗时与命中数 */
  function debug() {
    return { ...state.stats, running: state.running, reader: !!state.reader };
  }

  return { start, stop, snapshot, scanImage, toggleTorch, hasTorch, switchCamera, cameraIssue, libReady, debug };
})();
