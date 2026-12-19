(() => {
  const ROOM_CODE_REGEX = /^[A-Z0-9]{6}$/;

  const createRoomBtn = document.getElementById("createRoomBtn");
  const openScannerBtn = document.getElementById("openScannerBtn");
  const joinRoomForm = document.getElementById("joinRoomForm");
  const roomCodeInput = document.getElementById("roomCodeInput");
  const joinRoomBtn = document.getElementById("joinRoomBtn");
  const joinError = document.getElementById("joinError");

  const scannerModalEl = document.getElementById("qrScannerModal");
  const scannerModal = new bootstrap.Modal(scannerModalEl);
  const scannerStatus = document.getElementById("scannerStatus");
  const scannerError = document.getElementById("scannerError");
  const qrFileInput = document.getElementById("qrFileInput");
  const qrCaptureInput = document.getElementById("qrCaptureInput");
  const switchCameraBtn = document.getElementById("switchCameraBtn");
  const toastContainer = document.getElementById("toastContainer");

  let html5QrCode = null;
  let cameras = [];
  let activeCameraIdx = 0;
  let scannerRunning = false;
  let redirectInProgress = false;

  function showToast(message, variant = "danger") {
    const icon =
      variant === "success"
        ? "fa-circle-check text-success"
        : "fa-circle-exclamation text-danger";
    const toastEl = document.createElement("div");
    toastEl.className = "toast sh-toast align-items-center border-0 show";
    toastEl.setAttribute("role", "alert");

    const wrapper = document.createElement("div");
    wrapper.className = "d-flex align-items-center p-3 gap-2";

    const iEl = document.createElement("i");
    iEl.className = `fa-solid ${icon}`;

    const bodyEl = document.createElement("div");
    bodyEl.className = "small fw-medium flex-grow-1";
    bodyEl.textContent = message;

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "btn-close btn-sm";
    closeBtn.addEventListener("click", () => toastEl.remove());

    wrapper.append(iEl, bodyEl, closeBtn);
    toastEl.appendChild(wrapper);
    toastContainer.appendChild(toastEl);

    setTimeout(() => toastEl.remove(), 4000);
  }

  function showJoinError(message) {
    joinError.textContent = message;
    joinError.classList.remove("d-none");
  }

  function clearJoinError() {
    joinError.textContent = "";
    joinError.classList.add("d-none");
  }

  function extractRoomCode(decodedText) {
    if (!decodedText || typeof decodedText !== "string") return null;
    const trimmed = decodedText.trim();

    // Direct 6-character code
    const upper = trimmed.toUpperCase();
    if (ROOM_CODE_REGEX.test(upper)) {
      return upper;
    }

    // Full URL or relative path containing /room/<CODE>
    const pathMatch = trimmed.match(/\/room\/([A-Za-z0-9]{6})(?:[/?#]|$)/);
    if (pathMatch) {
      return pathMatch[1].toUpperCase();
    }

    // Fallback: parse as URL
    try {
      const parsed = new URL(trimmed);
      const segments = parsed.pathname.split("/").filter(Boolean);
      const roomIdx = segments.indexOf("room");
      if (roomIdx !== -1 && segments[roomIdx + 1]) {
        const candidate = segments[roomIdx + 1].toUpperCase();
        if (ROOM_CODE_REGEX.test(candidate)) {
          return candidate;
        }
      }
    } catch {
      // Not a valid URL
    }

    return null;
  }

  // Create room
  createRoomBtn.addEventListener("click", async () => {
    const originalHTML = createRoomBtn.innerHTML;
    createRoomBtn.disabled = true;
    createRoomBtn.innerHTML =
      '<span class="spinner-border spinner-border-sm mb-1" role="status"></span><span class="fs-6">Creating...</span><span class="tile-sub">Please wait</span>';

    try {
      const res = await fetch("/api/rooms", { method: "POST" });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "Could not create room.");
      }
      window.location.href = `/room/${encodeURIComponent(data.room_code)}`;
    } catch (err) {
      showToast(err.message || "Failed to create room. Please try again.");
      createRoomBtn.disabled = false;
      createRoomBtn.innerHTML = originalHTML;
    }
  });

  // Join room with code input
  roomCodeInput.addEventListener("input", () => {
    roomCodeInput.value = roomCodeInput.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6);
    clearJoinError();
  });

  joinRoomForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    clearJoinError();

    const code = roomCodeInput.value.trim().toUpperCase();
    if (!ROOM_CODE_REGEX.test(code)) {
      showJoinError("Please enter a valid 6-character alphanumeric room code.");
      roomCodeInput.focus();
      return;
    }

    joinRoomBtn.disabled = true;
    const origContent = joinRoomBtn.innerHTML;
    joinRoomBtn.innerHTML = '<span class="spinner-border spinner-border-sm" role="status"></span>';

    try {
      const res = await fetch(`/api/rooms/${encodeURIComponent(code)}`);
      const data = await res.json();
      if (!res.ok) {
        showJoinError(data.error || `Room ${code} was not found or has expired.`);
        return;
      }
      window.location.href = `/room/${encodeURIComponent(code)}`;
    } catch {
      showJoinError("Network error while checking the room code. Please try again.");
    } finally {
      joinRoomBtn.disabled = false;
      joinRoomBtn.innerHTML = origContent;
    }
  });

  // QR Scanner logic
  function setScannerError(msg) {
    if (!msg) {
      scannerError.classList.add("d-none");
      scannerError.textContent = "";
      return;
    }
    scannerError.textContent = msg;
    scannerError.classList.remove("d-none");
  }

  async function handleDecodedScan(decodedText) {
    if (redirectInProgress) return;
    const code = extractRoomCode(decodedText);
    if (!code) {
      setScannerError("QR code scanned, but it is not a valid Sharelly room code or link.");
      return;
    }

    redirectInProgress = true;
    scannerStatus.textContent = `Room ${code} found! Joining...`;
    setScannerError("");
    await stopScanner();
    window.location.href = `/room/${encodeURIComponent(code)}`;
  }

  async function stopScanner() {
    if (html5QrCode && scannerRunning) {
      try {
        await html5QrCode.stop();
      } catch {
        // Ignore stop errors if already stopped
      }
      scannerRunning = false;
    }
  }

  async function startScannerWithCamera(cameraConfig) {
    if (!window.Html5Qrcode) {
      setScannerError(
        "QR scanner library could not be loaded. Check your internet connection or join with the 6-character code."
      );
      return;
    }

    if (!html5QrCode) {
      html5QrCode = new Html5Qrcode("qr-reader");
    }

    await stopScanner();
    setScannerError("");
    scannerStatus.textContent = "Starting camera...";

    try {
      await html5QrCode.start(
        cameraConfig,
        {
          fps: 10,
          qrbox: { width: 220, height: 220 },
          aspectRatio: 1.0,
        },
        (decodedText) => {
          handleDecodedScan(decodedText);
        },
        () => {
          // Ignore per-frame decode misses
        }
      );
      scannerRunning = true;
      scannerStatus.textContent = "Point your camera at a Sharelly room QR code.";
    } catch (err) {
      scannerRunning = false;
      const msg = String(err || "");
      if (msg.toLowerCase().includes("permission") || msg.toLowerCase().includes("notallowed")) {
        setScannerError(
          "Camera permission was denied. Allow camera access in your browser, scan from an image below, or use the room code input."
        );
      } else if (!window.isSecureContext && location.hostname !== "localhost" && location.hostname !== "127.0.0.1") {
        setScannerError(
          "Browsers require HTTPS for live camera preview on a local network IP. Tap 'Take QR Photo' below to scan with your phone camera over HTTP, pick an image, or enter the 6-character room code."
        );
      } else {
        setScannerError(
          "Could not start camera. You can upload a QR screenshot with 'Scan from Image' or enter the room code manually."
        );
      }
      scannerStatus.textContent = "Camera unavailable.";
    }
  }

  async function initAndStartScanner() {
    redirectInProgress = false;
    if (!window.Html5Qrcode) {
      setScannerError("QR scanner library failed to load. Please use the room code input instead.");
      return;
    }

    try {
      cameras = await Html5Qrcode.getCameras();
      if (cameras && cameras.length > 1) {
        switchCameraBtn.classList.remove("d-none");
        // Prefer back/environment camera when available
        const backIdx = cameras.findIndex((c) => /back|rear|environment/i.test(c.label));
        activeCameraIdx = backIdx >= 0 ? backIdx : 0;
        await startScannerWithCamera(cameras[activeCameraIdx].id);
        return;
      }
      switchCameraBtn.classList.add("d-none");
    } catch {
      switchCameraBtn.classList.add("d-none");
    }

    await startScannerWithCamera({ facingMode: "environment" });
  }

  openScannerBtn.addEventListener("click", () => {
    setScannerError("");
    scannerStatus.textContent = "Point your camera at a Sharelly room QR code.";
    scannerModal.show();
  });

  scannerModalEl.addEventListener("shown.bs.modal", () => {
    initAndStartScanner();
  });

  scannerModalEl.addEventListener("hidden.bs.modal", () => {
    stopScanner();
    if (html5QrCode) {
      try {
        html5QrCode.clear();
      } catch {
        // Ignore clear errors
      }
      html5QrCode = null;
    }
  });

  switchCameraBtn.addEventListener("click", async () => {
    if (!cameras || cameras.length < 2) return;
    activeCameraIdx = (activeCameraIdx + 1) % cameras.length;
    await startScannerWithCamera(cameras[activeCameraIdx].id);
  });

  async function scanImageFile(file) {
    if (!file) return;

    if (!window.Html5Qrcode) {
      setScannerError("QR scanner library is unavailable.");
      return;
    }

    await stopScanner();
    if (!html5QrCode) {
      html5QrCode = new Html5Qrcode("qr-reader");
    }

    scannerStatus.textContent = "Scanning QR photo...";
    setScannerError("");

    try {
      const decodedText = await html5QrCode.scanFile(file, true);
      await handleDecodedScan(decodedText);
    } catch {
      setScannerError("No valid QR code found in that photo. Please try holding steady and closer, or enter the room code.");
      scannerStatus.textContent = "Scan failed.";
    }
  }

  qrFileInput.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    qrFileInput.value = "";
    await scanImageFile(file);
  });

  if (qrCaptureInput) {
    qrCaptureInput.addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      qrCaptureInput.value = "";
      await scanImageFile(file);
    });
  }
})();
