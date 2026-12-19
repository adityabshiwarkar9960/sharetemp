(() => {
  const configEl = document.getElementById("room-config");
  const CONFIG = JSON.parse(configEl.textContent);
  const ROOM_CODE = CONFIG.roomCode;
  const JOIN_URL = CONFIG.joinUrl;
  const MAX_BYTES = CONFIG.maxFileSizeMb * 1024 * 1024;
  const ALLOWED_EXTS = new Set(CONFIG.allowedExtensions || []);
  const POLL_INTERVAL_MS = 2000;
  const SENDER_STORAGE_KEY = "sharelly-sender-name";

  // Elements
  const feedScroll = document.getElementById("feedScroll");
  const feedContainer = document.getElementById("feedContainer");
  const emptyState = document.getElementById("emptyState");
  const scrollBottomBtn = document.getElementById("scrollBottomBtn");
  const liveDot = document.getElementById("liveDot");
  const liveStatusText = document.getElementById("liveStatusText");
  const itemCountText = document.getElementById("itemCountText");

  const editNameBtn = document.getElementById("editNameBtn");
  const senderNameDisplay = document.getElementById("senderNameDisplay");
  const senderNameInput = document.getElementById("senderNameInput");
  const nameForm = document.getElementById("nameForm");
  const nameModal = new bootstrap.Modal(document.getElementById("nameModal"));

  const copyLinkBtn = document.getElementById("copyLinkBtn");
  const modalCopyLinkBtn = document.getElementById("modalCopyLinkBtn");
  const showQrBtn = document.getElementById("showQrBtn");
  const emptyShowQrBtn = document.getElementById("emptyShowQrBtn");
  const qrModalEl = document.getElementById("qrModal");
  const qrModal = new bootstrap.Modal(qrModalEl);
  const qrCodeContainer = document.getElementById("qrCodeContainer");
  const downloadQrBtn = document.getElementById("downloadQrBtn");

  const deleteRoomBtn = document.getElementById("deleteRoomBtn");
  const confirmDeleteBtn = document.getElementById("confirmDeleteBtn");
  const deleteModal = new bootstrap.Modal(document.getElementById("deleteModal"));
  const roomGoneModal = new bootstrap.Modal(document.getElementById("roomGoneModal"));

  const lightboxModal = new bootstrap.Modal(document.getElementById("lightboxModal"));
  const lightboxImg = document.getElementById("lightboxImg");
  const lightboxTitle = document.getElementById("lightboxTitle");
  const lightboxDownloadBtn = document.getElementById("lightboxDownloadBtn");

  const textForm = document.getElementById("textForm");
  const textInput = document.getElementById("textInput");
  const sendBtn = document.getElementById("sendBtn");
  const attachBtn = document.getElementById("attachBtn");
  const fileInput = document.getElementById("fileInput");

  const uploadStatus = document.getElementById("uploadStatus");
  const uploadFileName = document.getElementById("uploadFileName");
  const uploadPercent = document.getElementById("uploadPercent");
  const uploadProgressBar = document.getElementById("uploadProgressBar");

  const confirmUploadModalEl = document.getElementById("confirmUploadModal");
  const confirmUploadModal = new bootstrap.Modal(confirmUploadModalEl);
  const confirmUploadSummary = document.getElementById("confirmUploadSummary");
  const pendingFilesList = document.getElementById("pendingFilesList");
  const confirmSendFilesBtn = document.getElementById("confirmSendFilesBtn");
  const confirmSendLabel = document.getElementById("confirmSendLabel");

  const dropOverlay = document.getElementById("dropOverlay");
  const toastContainer = document.getElementById("toastContainer");

  // State
  let senderName = loadOrCreateSenderName();
  let lastItemId = 0;
  const renderedIds = new Set();
  let pollTimer = null;
  let isPolling = false;
  let roomClosed = false;
  let qrGenerated = false;
  let dragDepth = 0;
  let uploadQueue = [];
  let pendingFiles = [];
  let pendingPreviewUrls = [];
  let confirmedPending = false;
  let isUploading = false;

  senderNameDisplay.textContent = senderName;

  // -------------------------------------------------------------------------
  // Identity
  // -------------------------------------------------------------------------
  function loadOrCreateSenderName() {
    const saved = (localStorage.getItem(SENDER_STORAGE_KEY) || "").trim();
    if (saved) return saved.slice(0, 32);
    const num = Math.floor(100 + Math.random() * 900);
    const generated = `Guest-${num}`;
    localStorage.setItem(SENDER_STORAGE_KEY, generated);
    return generated;
  }

  function saveSenderName(name) {
    const cleaned = name.trim().slice(0, 32);
    if (!cleaned) return;
    senderName = cleaned;
    localStorage.setItem(SENDER_STORAGE_KEY, senderName);
    senderNameDisplay.textContent = senderName;
  }

  editNameBtn.addEventListener("click", () => {
    senderNameInput.value = senderName;
    nameModal.show();
    setTimeout(() => senderNameInput.select(), 180);
  });

  nameForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const val = senderNameInput.value.trim();
    if (!val) return;
    saveSenderName(val);
    nameModal.hide();
    showToast(`Display name updated to ${senderName}`, "success");
  });

  // -------------------------------------------------------------------------
  // Utilities
  // -------------------------------------------------------------------------
  function showToast(message, variant = "info") {
    const iconMap = {
      success: "fa-circle-check text-success",
      danger: "fa-circle-exclamation text-danger",
      warning: "fa-triangle-exclamation text-warning",
      info: "fa-circle-info text-primary",
    };

    const toastEl = document.createElement("div");
    toastEl.className = "toast sh-toast align-items-center border-0 show";
    toastEl.setAttribute("role", "alert");

    const row = document.createElement("div");
    row.className = "d-flex align-items-center p-3 gap-2";

    const icon = document.createElement("i");
    icon.className = `fa-solid ${iconMap[variant] || iconMap.info}`;

    const text = document.createElement("div");
    text.className = "small fw-medium flex-grow-1";
    text.textContent = message;

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "btn-close btn-sm";
    closeBtn.addEventListener("click", () => toastEl.remove());

    row.append(icon, text, closeBtn);
    toastEl.appendChild(row);
    toastContainer.appendChild(toastEl);

    setTimeout(() => toastEl.remove(), variant === "danger" ? 5500 : 3200);
  }

  async function copyToClipboard(text) {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return;
    }
    // Fallback for plain HTTP LAN URLs
    const temp = document.createElement("textarea");
    temp.value = text;
    temp.style.position = "fixed";
    temp.style.opacity = "0";
    document.body.appendChild(temp);
    temp.focus();
    temp.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(temp);
    if (!ok) {
      throw new Error("Copy failed");
    }
  }

  function formatBytes(bytes) {
    if (bytes == null || isNaN(bytes)) return "";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  function formatTimestamp(isoString) {
    if (!isoString) return "";
    const date = new Date(isoString);
    if (isNaN(date.getTime())) return "";
    return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }

  function getFileExtension(name) {
    if (!name || !name.includes(".")) return "";
    return name.split(".").pop().toLowerCase().trim();
  }

  function getDocBadge(filename, itemType) {
    const ext = itemType === "pdf" ? "pdf" : getFileExtension(filename);
    if (ext === "pdf") {
      return { icon: "fa-solid fa-file-pdf", cls: "doc-icon-pdf", label: "PDF Document" };
    }
    if (ext === "doc" || ext === "docx") {
      return { icon: "fa-solid fa-file-word", cls: "doc-icon-word", label: `${ext.toUpperCase()} Document` };
    }
    if (ext === "ppt" || ext === "pptx") {
      return { icon: "fa-solid fa-file-powerpoint", cls: "doc-icon-ppt", label: `${ext.toUpperCase()} Presentation` };
    }
    if (ext === "zip") {
      return { icon: "fa-solid fa-file-zipper", cls: "doc-icon-zip", label: "ZIP Archive" };
    }
    if (ext === "txt") {
      return { icon: "fa-solid fa-file-lines", cls: "doc-icon-txt", label: "Text File" };
    }
    return { icon: "fa-solid fa-file", cls: "doc-icon-txt", label: ext ? `${ext.toUpperCase()} File` : "Document" };
  }

  function appendLinkifiedText(container, rawText) {
    const urlRegex = /(https?:\/\/[^\s<>"']+)/gi;
    let lastIndex = 0;
    let match;

    while ((match = urlRegex.exec(rawText)) !== null) {
      if (match.index > lastIndex) {
        container.appendChild(document.createTextNode(rawText.slice(lastIndex, match.index)));
      }
      const rawUrl = match[0];
      // Trim trailing punctuation commonly stuck to URLs in prose
      const trimmedUrl = rawUrl.replace(/[.,!?;:)\]]+$/, "");
      const trailing = rawUrl.slice(trimmedUrl.length);

      const link = document.createElement("a");
      link.href = trimmedUrl;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = trimmedUrl;
      container.appendChild(link);

      if (trailing) {
        container.appendChild(document.createTextNode(trailing));
      }
      lastIndex = match.index + rawUrl.length;
    }

    if (lastIndex < rawText.length) {
      container.appendChild(document.createTextNode(rawText.slice(lastIndex)));
    }
  }

  function isNearBottom() {
    const threshold = 110;
    return feedScroll.scrollHeight - feedScroll.scrollTop - feedScroll.clientHeight < threshold;
  }

  function scrollToBottom(smooth = true) {
    feedScroll.scrollTo({
      top: feedScroll.scrollHeight,
      behavior: smooth ? "smooth" : "auto",
    });
    scrollBottomBtn.classList.add("d-none");
  }

  feedScroll.addEventListener("scroll", () => {
    if (isNearBottom()) {
      scrollBottomBtn.classList.add("d-none");
    }
  });

  scrollBottomBtn.addEventListener("click", () => scrollToBottom(true));

  function updateItemCount() {
    const count = renderedIds.size;
    itemCountText.textContent = count === 0 ? "" : count === 1 ? "1 item" : `${count} items`;
  }

  function setOnlineStatus(online) {
    if (online) {
      liveDot.classList.remove("offline");
      if (liveStatusText) liveStatusText.textContent = "Live";
    } else {
      liveDot.classList.add("offline");
      if (liveStatusText) liveStatusText.textContent = "Reconnecting…";
    }
  }

  // -------------------------------------------------------------------------
  // Render items (XSS-safe DOM construction)
  // -------------------------------------------------------------------------
  function createItemElement(item) {
    const isOwn = item.sender_name === senderName;

    const row = document.createElement("div");
    row.className = `item-row${isOwn ? " is-own" : ""}`;
    row.dataset.itemId = String(item.id);

    // Meta line (sender + timestamp)
    const meta = document.createElement("div");
    meta.className = "item-meta";

    const senderEl = document.createElement("span");
    senderEl.className = "item-sender";
    senderEl.textContent = isOwn ? `${item.sender_name} (You)` : item.sender_name;

    const dotEl = document.createElement("span");
    dotEl.textContent = "·";

    const timeEl = document.createElement("span");
    timeEl.textContent = formatTimestamp(item.created_at);

    meta.append(senderEl, dotEl, timeEl);
    row.appendChild(meta);

    if (item.item_type === "text") {
      const bubble = document.createElement("div");
      bubble.className = "item-bubble text-bubble";

      const content = document.createElement("div");
      content.className = "bubble-text-content";
      appendLinkifiedText(content, item.text_content || "");

      const actions = document.createElement("div");
      actions.className = "bubble-actions";

      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "mini-action-btn";
      copyBtn.innerHTML = '<i class="fa-regular fa-copy"></i> <span>Copy</span>';
      copyBtn.addEventListener("click", async () => {
        try {
          await copyToClipboard(item.text_content || "");
          copyBtn.innerHTML = '<i class="fa-solid fa-check"></i> <span>Copied</span>';
          setTimeout(() => {
            copyBtn.innerHTML = '<i class="fa-regular fa-copy"></i> <span>Copy</span>';
          }, 1600);
        } catch {
          showToast("Could not copy text to clipboard.", "warning");
        }
      });

      actions.appendChild(copyBtn);
      bubble.append(content, actions);
      row.appendChild(bubble);
      return row;
    }

    if (item.item_type === "image") {
      const bubble = document.createElement("div");
      bubble.className = "item-bubble image-bubble";

      const previewBtn = document.createElement("button");
      previewBtn.type = "button";
      previewBtn.className = "image-preview-btn";
      previewBtn.title = "Click to view full screen";

      const img = document.createElement("img");
      img.src = item.file_url;
      img.alt = item.original_filename || "Shared image";
      img.className = "image-preview-img";
      img.loading = "lazy";
      previewBtn.appendChild(img);

      previewBtn.addEventListener("click", () => {
        lightboxImg.src = item.file_url;
        lightboxImg.alt = item.original_filename || "Shared image";
        lightboxTitle.textContent = item.original_filename || "Image preview";
        lightboxDownloadBtn.href = item.download_url;
        lightboxDownloadBtn.setAttribute("download", item.original_filename || "image");
        lightboxModal.show();
      });

      const footer = document.createElement("div");
      footer.className = "media-footer";

      const metaBox = document.createElement("div");
      metaBox.className = "media-meta";

      const nameEl = document.createElement("span");
      nameEl.className = "media-name";
      nameEl.textContent = item.original_filename || "image";
      nameEl.title = item.original_filename || "";

      const sizeEl = document.createElement("span");
      sizeEl.className = "media-size";
      sizeEl.textContent = formatBytes(item.file_size);

      metaBox.append(nameEl, sizeEl);

      const dlBtn = document.createElement("a");
      dlBtn.href = item.download_url;
      dlBtn.setAttribute("download", item.original_filename || "image");
      dlBtn.className = "mini-action-btn flex-shrink-0";
      dlBtn.innerHTML = '<i class="fa-solid fa-download"></i> <span>Download</span>';

      footer.append(metaBox, dlBtn);
      bubble.append(previewBtn, footer);
      row.appendChild(bubble);
      return row;
    }

    // PDF or Document card
    const badge = getDocBadge(item.original_filename, item.item_type);
    const bubble = document.createElement("div");
    bubble.className = "item-bubble doc-bubble";

    const cardMain = document.createElement("div");
    cardMain.className = "doc-card-main";

    const iconBox = document.createElement("div");
    iconBox.className = `doc-icon-badge ${badge.cls}`;
    const iconEl = document.createElement("i");
    iconEl.className = badge.icon;
    iconBox.appendChild(iconEl);

    const details = document.createElement("div");
    details.className = "doc-details";

    const filenameEl = document.createElement("div");
    filenameEl.className = "doc-filename";
    filenameEl.textContent = item.original_filename || "document";
    filenameEl.title = item.original_filename || "";

    const subEl = document.createElement("div");
    subEl.className = "doc-sub";
    subEl.textContent = `${badge.label} · ${formatBytes(item.file_size)}`;

    details.append(filenameEl, subEl);
    cardMain.append(iconBox, details);

    const actions = document.createElement("div");
    actions.className = "doc-actions";

    if (item.item_type === "pdf") {
      const previewLink = document.createElement("a");
      previewLink.href = item.file_url;
      previewLink.target = "_blank";
      previewLink.rel = "noopener noreferrer";
      previewLink.className = "mini-action-btn";
      previewLink.innerHTML = '<i class="fa-regular fa-eye"></i> <span>Preview</span>';
      actions.appendChild(previewLink);
    }

    const dlLink = document.createElement("a");
    dlLink.href = item.download_url;
    dlLink.setAttribute("download", item.original_filename || "file");
    dlLink.className = "mini-action-btn";
    dlLink.innerHTML = '<i class="fa-solid fa-download"></i> <span>Download</span>';
    actions.appendChild(dlLink);

    bubble.append(cardMain, actions);
    row.appendChild(bubble);
    return row;
  }

  function appendItems(items, forceScroll = false) {
    if (!items || items.length === 0) return;

    const shouldStick = forceScroll || isNearBottom() || renderedIds.size === 0;
    let addedAny = false;

    for (const item of items) {
      if (renderedIds.has(item.id)) continue;
      renderedIds.add(item.id);
      if (item.id > lastItemId) {
        lastItemId = item.id;
      }
      emptyState.classList.add("d-none");
      feedContainer.appendChild(createItemElement(item));
      addedAny = true;
    }

    if (!addedAny) return;
    updateItemCount();

    if (shouldStick) {
      scrollToBottom(renderedIds.size > items.length);
    } else {
      scrollBottomBtn.classList.remove("d-none");
    }
  }

  // -------------------------------------------------------------------------
  // Polling
  // -------------------------------------------------------------------------
  function handleRoomClosed() {
    if (roomClosed) return;
    roomClosed = true;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    setOnlineStatus(false);
    roomGoneModal.show();
  }

  async function pollItems(isInitial = false) {
    if (roomClosed || isPolling) return;
    isPolling = true;
    try {
      const res = await fetch(
        `/api/rooms/${encodeURIComponent(ROOM_CODE)}/items?after_id=${lastItemId}`,
        { cache: "no-store" }
      );
      if (res.status === 404) {
        handleRoomClosed();
        return;
      }
      if (!res.ok) {
        setOnlineStatus(false);
        return;
      }
      const data = await res.json();
      setOnlineStatus(true);
      appendItems(data.items, isInitial);
    } catch {
      setOnlineStatus(false);
    } finally {
      isPolling = false;
    }
  }

  function startPolling() {
    pollItems(true);
    pollTimer = setInterval(() => {
      if (!document.hidden) {
        pollItems(false);
      }
    }, POLL_INTERVAL_MS);
  }

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && !roomClosed) {
      pollItems(false);
    }
  });

  // -------------------------------------------------------------------------
  // Sending text
  // -------------------------------------------------------------------------
  function autoResizeTextarea() {
    textInput.style.height = "auto";
    textInput.style.height = `${Math.min(textInput.scrollHeight, 132)}px`;
    sendBtn.disabled = textInput.value.trim().length === 0;
  }

  textInput.addEventListener("input", autoResizeTextarea);

  textInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (!sendBtn.disabled) {
        textForm.requestSubmit();
      }
    }
  });

  textForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const content = textInput.value.trim();
    if (!content) return;

    sendBtn.disabled = true;
    const origIcon = sendBtn.innerHTML;
    sendBtn.innerHTML = '<span class="spinner-border spinner-border-sm" role="status"></span>';

    try {
      const res = await fetch(`/api/rooms/${encodeURIComponent(ROOM_CODE)}/text`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text_content: content,
          sender_name: senderName,
        }),
      });
      const data = await res.json();
      if (res.status === 404) {
        handleRoomClosed();
        return;
      }
      if (!res.ok) {
        throw new Error(data.error || "Failed to send message.");
      }

      textInput.value = "";
      autoResizeTextarea();
      appendItems([data], true);
      textInput.focus();
    } catch (err) {
      showToast(err.message || "Could not send message.", "danger");
      sendBtn.disabled = textInput.value.trim().length === 0;
    } finally {
      sendBtn.innerHTML = origIcon;
    }
  });

  // -------------------------------------------------------------------------
  // File upload (with progress bar + validation + drag & drop)
  // -------------------------------------------------------------------------
  attachBtn.addEventListener("click", () => fileInput.click());

  fileInput.addEventListener("change", () => {
    const files = Array.from(fileInput.files || []);
    fileInput.value = "";
    enqueueFiles(files);
  });

  function enqueueFiles(files) {
    if (!files || files.length === 0) return;

    let addedCount = 0;
    for (const file of files) {
      const ext = getFileExtension(file.name);
      if (!ALLOWED_EXTS.has(ext)) {
        showToast(
          `'${file.name}' is not a supported file type. Allowed: PDF, images, DOC/DOCX, PPT/PPTX, TXT, ZIP.`,
          "danger"
        );
        continue;
      }
      if (file.size === 0) {
        showToast(`'${file.name}' is empty and cannot be uploaded.`, "warning");
        continue;
      }
      if (file.size > MAX_BYTES) {
        showToast(
          `'${file.name}' (${formatBytes(file.size)}) exceeds the ${CONFIG.maxFileSizeMb} MB limit.`,
          "danger"
        );
        continue;
      }

      const alreadyAdded = pendingFiles.some(
        (existing) =>
          existing.name === file.name &&
          existing.size === file.size &&
          existing.lastModified === file.lastModified
      );
      if (!alreadyAdded) {
        pendingFiles.push(file);
        addedCount++;
      }
    }

    if (pendingFiles.length > 0 && addedCount > 0) {
      renderPendingFiles();
      if (!confirmUploadModalEl.classList.contains("show")) {
        confirmedPending = false;
        confirmUploadModal.show();
      }
    }
  }

  function revokePendingPreviews() {
    for (const url of pendingPreviewUrls) {
      URL.revokeObjectURL(url);
    }
    pendingPreviewUrls = [];
  }

  function isImageExtension(filename) {
    const ext = getFileExtension(filename);
    return ["png", "jpg", "jpeg", "gif", "webp"].includes(ext);
  }

  function renderPendingFiles() {
    revokePendingPreviews();
    pendingFilesList.innerHTML = "";

    const totalSize = pendingFiles.reduce((sum, f) => sum + f.size, 0);
    const count = pendingFiles.length;
    confirmUploadSummary.textContent =
      count === 1
        ? `1 file ready · ${formatBytes(totalSize)} — click Share to send`
        : `${count} files ready · ${formatBytes(totalSize)} — click Share to send`;
    confirmSendLabel.textContent = count === 1 ? "Share" : `Share ${count} Files`;
    confirmSendFilesBtn.disabled = count === 0;

    pendingFiles.forEach((file, index) => {
      const row = document.createElement("div");
      row.className = "pending-file-row";

      if (isImageExtension(file.name)) {
        const previewUrl = URL.createObjectURL(file);
        pendingPreviewUrls.push(previewUrl);
        const img = document.createElement("img");
        img.src = previewUrl;
        img.alt = file.name;
        img.className = "pending-file-thumb";
        row.appendChild(img);
      } else {
        const badge = getDocBadge(file.name, getFileExtension(file.name) === "pdf" ? "pdf" : "doc");
        const iconBox = document.createElement("div");
        iconBox.className = `pending-file-icon ${badge.cls}`;
        const iconEl = document.createElement("i");
        iconEl.className = badge.icon;
        iconBox.appendChild(iconEl);
        row.appendChild(iconBox);
      }

      const info = document.createElement("div");
      info.className = "min-w-0 flex-grow-1";

      const nameEl = document.createElement("div");
      nameEl.className = "doc-filename";
      nameEl.textContent = file.name;
      nameEl.title = file.name;

      const sizeEl = document.createElement("div");
      sizeEl.className = "doc-sub";
      sizeEl.textContent = formatBytes(file.size);

      info.append(nameEl, sizeEl);

      const removeBtn = document.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "pending-file-remove";
      removeBtn.title = `Remove ${file.name}`;
      removeBtn.setAttribute("aria-label", `Remove ${file.name}`);
      removeBtn.innerHTML = '<i class="fa-solid fa-xmark"></i>';
      removeBtn.addEventListener("click", () => {
        pendingFiles.splice(index, 1);
        if (pendingFiles.length === 0) {
          confirmUploadModal.hide();
        } else {
          renderPendingFiles();
        }
      });

      row.append(info, removeBtn);
      pendingFilesList.appendChild(row);
    });
  }

  confirmSendFilesBtn.addEventListener("click", () => {
    if (pendingFiles.length === 0) return;
    confirmedPending = true;
    const filesToSend = pendingFiles.slice();
    pendingFiles = [];
    confirmUploadModal.hide();
    uploadQueue.push(...filesToSend);
    processUploadQueue();
  });

  confirmUploadModalEl.addEventListener("hidden.bs.modal", () => {
    revokePendingPreviews();
    if (!confirmedPending) {
      pendingFiles = [];
    }
    confirmedPending = false;
  });

  function processUploadQueue() {
    if (isUploading || uploadQueue.length === 0) return;
    isUploading = true;

    const file = uploadQueue.shift();
    uploadStatus.classList.remove("d-none");
    uploadFileName.textContent = `Uploading ${file.name}…`;
    uploadPercent.textContent = "0%";
    uploadProgressBar.style.width = "0%";

    const formData = new FormData();
    formData.append("file", file);
    formData.append("sender_name", senderName);

    const xhr = new XMLHttpRequest();
    xhr.open("POST", `/api/rooms/${encodeURIComponent(ROOM_CODE)}/upload`);

    xhr.upload.addEventListener("progress", (e) => {
      if (e.lengthComputable) {
        const pct = Math.round((e.loaded / e.total) * 100);
        uploadPercent.textContent = `${pct}%`;
        uploadProgressBar.style.width = `${pct}%`;
      }
    });

    xhr.addEventListener("load", () => {
      let data = {};
      try {
        data = JSON.parse(xhr.responseText || "{}");
      } catch {
        data = {};
      }

      if (xhr.status === 404) {
        handleRoomClosed();
      } else if (xhr.status >= 200 && xhr.status < 300) {
        appendItems([data], true);
        showToast(`Shared ${file.name}`, "success");
      } else {
        showToast(data.error || `Failed to upload ${file.name}.`, "danger");
      }

      finishOneUpload();
    });

    xhr.addEventListener("error", () => {
      showToast(`Network error while uploading ${file.name}.`, "danger");
      finishOneUpload();
    });

    xhr.send(formData);
  }

  function finishOneUpload() {
    isUploading = false;
    if (uploadQueue.length > 0) {
      processUploadQueue();
    } else {
      uploadStatus.classList.add("d-none");
      uploadProgressBar.style.width = "0%";
    }
  }

  // Drag & drop anywhere in the room window
  window.addEventListener("dragenter", (e) => {
    if (!e.dataTransfer || !Array.from(e.dataTransfer.types).includes("Files")) return;
    e.preventDefault();
    dragDepth++;
    dropOverlay.classList.add("is-active");
  });

  window.addEventListener("dragover", (e) => {
    if (!e.dataTransfer || !Array.from(e.dataTransfer.types).includes("Files")) return;
    e.preventDefault();
  });

  window.addEventListener("dragleave", () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) {
      dropOverlay.classList.remove("is-active");
    }
  });

  window.addEventListener("drop", (e) => {
    e.preventDefault();
    dragDepth = 0;
    dropOverlay.classList.remove("is-active");
    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      enqueueFiles(Array.from(e.dataTransfer.files));
    }
  });

  // -------------------------------------------------------------------------
  // Header actions: Copy Link, QR Modal, Delete Room
  // -------------------------------------------------------------------------
  async function handleCopyRoomLink(buttonEl) {
    try {
      await copyToClipboard(JOIN_URL);
      showToast("Room link copied to clipboard!", "success");
      if (buttonEl) {
        const orig = buttonEl.innerHTML;
        buttonEl.innerHTML = '<i class="fa-solid fa-check text-success"></i><span class="btn-label">Copied</span>';
        setTimeout(() => {
          buttonEl.innerHTML = orig;
        }, 1600);
      }
    } catch {
      showToast("Could not copy link automatically.", "warning");
    }
  }

  copyLinkBtn.addEventListener("click", () => handleCopyRoomLink(copyLinkBtn));
  modalCopyLinkBtn.addEventListener("click", () => handleCopyRoomLink(modalCopyLinkBtn));

  function ensureQrGenerated() {
    if (qrGenerated) return;
    qrCodeContainer.innerHTML = "";
    if (!window.QRCode) {
      qrCodeContainer.textContent = "QR library failed to load.";
      return;
    }
    new QRCode(qrCodeContainer, {
      text: JOIN_URL,
      width: 200,
      height: 200,
      colorDark: "#0f172a",
      colorLight: "#ffffff",
      correctLevel: QRCode.CorrectLevel.M,
    });
    qrGenerated = true;
  }

  function openQrModal() {
    ensureQrGenerated();
    qrModal.show();
  }

  showQrBtn.addEventListener("click", openQrModal);
  emptyShowQrBtn.addEventListener("click", openQrModal);

  downloadQrBtn.addEventListener("click", () => {
    ensureQrGenerated();
    const canvas = qrCodeContainer.querySelector("canvas");
    const img = qrCodeContainer.querySelector("img");
    let dataUrl = "";
    if (canvas) {
      dataUrl = canvas.toDataURL("image/png");
    } else if (img && img.src) {
      dataUrl = img.src;
    }
    if (!dataUrl) {
      showToast("QR image is not ready yet.", "warning");
      return;
    }
    const a = document.createElement("a");
    a.href = dataUrl;
    a.download = `sharelly-room-${ROOM_CODE}.png`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  });

  deleteRoomBtn.addEventListener("click", () => deleteModal.show());

  confirmDeleteBtn.addEventListener("click", async () => {
    confirmDeleteBtn.disabled = true;
    const origText = confirmDeleteBtn.textContent;
    confirmDeleteBtn.textContent = "Deleting…";

    try {
      const res = await fetch(`/api/rooms/${encodeURIComponent(ROOM_CODE)}`, {
        method: "DELETE",
      });
      if (!res.ok && res.status !== 404) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || "Could not delete room.");
      }
      roomClosed = true;
      if (pollTimer) clearInterval(pollTimer);
      window.location.href = `/?notice=${encodeURIComponent(`Room ${ROOM_CODE} and its files were deleted.`)}`;
    } catch (err) {
      showToast(err.message || "Failed to delete room.", "danger");
      confirmDeleteBtn.disabled = false;
      confirmDeleteBtn.textContent = origText;
    }
  });

  // Start real-time sync
  startPolling();
})();
