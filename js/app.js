(function () {
  'use strict';

  var MAX_CANVAS_PIXELS = 4096 * 4096;
  var MAX_DIMENSION = 16384;
  var DEBOUNCE_MS = 200;
  var IMAGE_EXT = /\.(jpe?g|png|gif|webp|bmp|svg)$/i;

  // ── compress ──────────────────────────────────────────────

  function calcSize(width, height, maxSize) {
    if (!maxSize || Math.max(width, height) <= maxSize) {
      return { width: width, height: height };
    }
    var ratio = maxSize / Math.max(width, height);
    return {
      width: Math.round(width * ratio),
      height: Math.round(height * ratio),
    };
  }

  function formatSize(bytes) {
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / 1024 / 1024).toFixed(2) + ' MB';
  }

  function isImageFile(file) {
    return file && (file.type.indexOf('image/') === 0 || IMAGE_EXT.test(file.name));
  }

  function validateCanvasSize(width, height) {
    if (width > MAX_DIMENSION || height > MAX_DIMENSION) {
      throw new Error('图片尺寸过大（最大边长 ' + MAX_DIMENSION + 'px），请缩小后重试');
    }
    if (width * height > MAX_CANVAS_PIXELS) {
      throw new Error('图片像素过多，请降低「最大边长」后重试');
    }
  }

  function readExifOrientation(file) {
    return new Promise(function (resolve) {
      var reader = new FileReader();
      reader.onload = function (e) {
        var orientation = 1;
        try {
          var view = new DataView(e.target.result);
          if (view.byteLength < 4 || view.getUint16(0, false) !== 0xFFD8) {
            resolve(1);
            return;
          }
          var offset = 2;
          while (offset < view.byteLength - 4) {
            var marker = view.getUint16(offset, false);
            offset += 2;
            if (marker === 0xFFE1) {
              var exifStart = offset + 6;
              if (view.getUint32(offset + 2, false) !== 0x45786966) break;
              var little = view.getUint16(exifStart, false) === 0x4949;
              var ifd = view.getUint32(exifStart + 4, little) + exifStart;
              var count = view.getUint16(ifd, little);
              for (var i = 0; i < count; i++) {
                var entry = ifd + 2 + i * 12;
                if (view.getUint16(entry, little) === 0x0112) {
                  orientation = view.getUint16(entry + 8, little);
                  break;
                }
              }
              break;
            }
            if ((marker & 0xFF00) !== 0xFF00) break;
            offset += view.getUint16(offset, false);
          }
        } catch (err) { /* ignore */ }
        resolve(orientation >= 1 && orientation <= 8 ? orientation : 1);
      };
      reader.onerror = function () { resolve(1); };
      reader.readAsArrayBuffer(file.slice(0, 65536));
    });
  }

  function getOrientedSize(width, height, orientation) {
    if (orientation >= 5 && orientation <= 8) {
      return { width: height, height: width };
    }
    return { width: width, height: height };
  }

  function drawOrientedImage(ctx, source, orientation, destW, destH) {
    var srcW = source.width || source.naturalWidth;
    var srcH = source.height || source.naturalHeight;
    ctx.save();
    switch (orientation) {
      case 2: ctx.translate(destW, 0); ctx.scale(-1, 1); break;
      case 3: ctx.translate(destW, destH); ctx.scale(-1, -1); break;
      case 4: ctx.translate(0, destH); ctx.scale(1, -1); break;
      case 5: ctx.rotate(0.5 * Math.PI); ctx.translate(0, -destH); break;
      case 6: ctx.rotate(0.5 * Math.PI); ctx.translate(0, -destW); break;
      case 7: ctx.rotate(0.5 * Math.PI); ctx.translate(destW, -destH); ctx.scale(-1, 1); break;
      case 8: ctx.rotate(-0.5 * Math.PI); ctx.translate(-destW, 0); break;
      default: break;
    }
    ctx.drawImage(source, 0, 0, srcW, srcH, 0, 0, destW, destH);
    ctx.restore();
  }

  function loadImageElement(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = function () {
        URL.revokeObjectURL(url);
        reject(new Error('图片加载失败'));
      };
      img.src = url;
    });
  }

  function loadImageData(file) {
    if (typeof createImageBitmap === 'function') {
      return createImageBitmap(file, { imageOrientation: 'from-image' })
        .then(function (bitmap) {
          return {
            source: bitmap,
            width: bitmap.width,
            height: bitmap.height,
            orientation: 1,
            isBitmap: true,
          };
        })
        .catch(function () {
          return loadImageDataFallback(file);
        });
    }
    return loadImageDataFallback(file);
  }

  function loadImageDataFallback(file) {
    return Promise.all([loadImageElement(file), readExifOrientation(file)])
      .then(function (results) {
        var img = results[0];
        var orientation = results[1];
        var oriented = getOrientedSize(img.naturalWidth, img.naturalHeight, orientation);
        return {
          source: img,
          width: oriented.width,
          height: oriented.height,
          orientation: orientation,
          isBitmap: false,
        };
      });
  }

  function detectWebpSupport() {
    return new Promise(function (resolve) {
      var canvas = document.createElement('canvas');
      canvas.width = 2;
      canvas.height = 2;
      canvas.toBlob(function (blob) { resolve(!!blob); }, 'image/webp', 0.8);
    });
  }

  function compressImageData(imageData, options) {
    var quality = options.quality;
    var maxSize = options.maxSize;
    var mimeType = options.mimeType;

    var size = calcSize(imageData.width, imageData.height, maxSize);
    var width = size.width;
    var height = size.height;
    validateCanvasSize(width, height);

    var canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    var ctx = canvas.getContext('2d');

    if (mimeType === 'image/jpeg' || mimeType === 'image/webp') {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, width, height);
    }

    if (imageData.isBitmap || imageData.orientation === 1) {
      ctx.drawImage(imageData.source, 0, 0, width, height);
    } else {
      drawOrientedImage(ctx, imageData.source, imageData.orientation, width, height);
    }

    var q = mimeType === 'image/png' ? undefined : quality;

    return new Promise(function (resolve, reject) {
      canvas.toBlob(
        function (result) {
          if (result) resolve({ blob: result, width: width, height: height });
          else {
            var msg = mimeType === 'image/webp'
              ? '当前浏览器不支持 WebP 导出，请换 JPEG 格式'
              : '压缩失败';
            reject(new Error(msg));
          }
        },
        mimeType,
        q
      );
    });
  }

  function getExtension(mimeType) {
    var map = {
      'image/jpeg': 'jpg',
      'image/webp': 'webp',
      'image/png': 'png',
    };
    return map[mimeType] || 'jpg';
  }

  function getFormatWarnings(file, mimeType) {
    var warnings = [];
    if (file.type === 'image/gif') {
      warnings.push('GIF 动画仅压缩首帧，动效将丢失');
    }
    if (file.type === 'image/png' && mimeType === 'image/jpeg') {
      warnings.push('PNG 透明区域转为 JPEG 后变为白色背景');
    }
    return warnings;
  }

  // ── ui ──────────────────────────────────────────────────

  function initCompareSlider(container, beforeWrap, slider) {
    var dragging = false;

    function setPosition(percent) {
      var clamped = Math.max(0, Math.min(100, percent));
      beforeWrap.style.width = clamped + '%';
      slider.style.left = clamped + '%';
      slider.setAttribute('aria-valuenow', Math.round(clamped));
      slider.setAttribute('aria-valuetext', '对比位置 ' + Math.round(clamped) + '%');
    }

    function positionFromEvent(e) {
      var rect = container.getBoundingClientRect();
      var clientX = e.touches ? e.touches[0].clientX : e.clientX;
      var percent = ((clientX - rect.left) / rect.width) * 100;
      setPosition(percent);
    }

    function startDrag(e) {
      dragging = true;
      positionFromEvent(e);
      e.preventDefault();
    }

    function onMove(e) {
      if (!dragging) return;
      positionFromEvent(e);
    }

    function endDrag() {
      dragging = false;
    }

    container.addEventListener('mousedown', startDrag);
    container.addEventListener('touchstart', startDrag, { passive: false });
    window.addEventListener('mousemove', onMove);
    window.addEventListener('touchmove', onMove, { passive: true });
    window.addEventListener('mouseup', endDrag);
    window.addEventListener('touchend', endDrag);

    slider.addEventListener('keydown', function (e) {
      var current = parseFloat(slider.style.left) || 50;
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setPosition(current - 2);
      }
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        setPosition(current + 2);
      }
    });

    setPosition(50);
  }

  function syncCompareImages(container, beforeImg) {
    function resize() {
      beforeImg.style.width = container.offsetWidth + 'px';
      beforeImg.style.height = container.offsetHeight + 'px';
    }
    resize();
    var observer = new ResizeObserver(resize);
    observer.observe(container);
    return observer;
  }

  // ── main ────────────────────────────────────────────────

  var dropSection = document.getElementById('dropSection');
  var dropZone = document.getElementById('dropZone');
  var fileInput = document.getElementById('fileInput');
  var workspace = document.getElementById('workspace');
  var processing = document.getElementById('processing');

  var qualitySlider = document.getElementById('quality');
  var qualityVal = document.getElementById('qualityVal');
  var maxSizeSelect = document.getElementById('maxSize');
  var formatSelect = document.getElementById('format');
  var webpOption = document.getElementById('webpOption');
  var downloadBtn = document.getElementById('downloadBtn');
  var resetBtn = document.getElementById('resetBtn');

  var originalImg = document.getElementById('originalImg');
  var compressedImg = document.getElementById('compressedImg');
  var compareContainer = document.getElementById('compareContainer');
  var compareBeforeWrap = document.getElementById('compareBeforeWrap');
  var compareSlider = document.getElementById('compareSlider');

  var statOriginal = document.getElementById('statOriginal');
  var statCompressed = document.getElementById('statCompressed');
  var statSaved = document.getElementById('statSaved');
  var originalMeta = document.getElementById('originalMeta');
  var compressedMeta = document.getElementById('compressedMeta');

  var errorBanner = document.getElementById('errorBanner');
  var warnBanner = document.getElementById('warnBanner');
  var liveRegion = document.getElementById('liveRegion');
  var workspaceTitle = document.getElementById('workspaceTitle');
  var recompressOverlay = document.getElementById('recompressOverlay');
  var downloadBtnLabel = document.getElementById('downloadBtnLabel');

  var originalFile = null;
  var cachedImageData = null;
  var compressedBlob = null;
  var objectUrls = [];
  var resizeObserver = null;
  var compressRequestId = 0;
  var debounceTimer = null;
  var downloadFeedbackTimer = null;
  var webpSupported = true;

  function trackUrl(url) {
    objectUrls.push(url);
    return url;
  }

  function revokeUrls() {
    objectUrls.forEach(function (url) { URL.revokeObjectURL(url); });
    objectUrls = [];
  }

  function clearImageCache() {
    if (cachedImageData && cachedImageData.isBitmap && cachedImageData.source.close) {
      cachedImageData.source.close();
    }
    cachedImageData = null;
  }

  function getSettings() {
    return {
      quality: parseInt(qualitySlider.value, 10) / 100,
      maxSize: parseInt(maxSizeSelect.value, 10),
      mimeType: formatSelect.value,
    };
  }

  function showError(message) {
    errorBanner.textContent = message;
    errorBanner.classList.remove('hidden');
    liveRegion.textContent = message;
  }

  function clearError() {
    errorBanner.textContent = '';
    errorBanner.classList.add('hidden');
  }

  function showWarnings(warnings) {
    if (!warnings.length) {
      warnBanner.classList.add('hidden');
      warnBanner.textContent = '';
      return;
    }
    warnBanner.textContent = warnings.join('；');
    warnBanner.classList.remove('hidden');
  }

  function updateSavedStat(fileSize, blobSize) {
    var saved = fileSize - blobSize;
    var ratio = fileSize > 0 ? ((saved / fileSize) * 100).toFixed(1) : '0';
    var statSavedWrap = statSaved.parentElement;
    statSavedWrap.classList.remove('stat-increased');

    if (saved > 0) {
      statSaved.textContent = formatSize(saved) + ' (' + ratio + '%)';
    } else if (saved < 0) {
      statSavedWrap.classList.add('stat-increased');
      statSaved.textContent = '增大 ' + formatSize(-saved) + ' (' + Math.abs(ratio) + '%)';
    } else {
      statSaved.textContent = '体积未变';
    }
  }

  function announceResult(file, result, settings) {
    var saved = file.size - result.blob.size;
    var text = saved > 0
      ? '压缩完成，节省 ' + formatSize(saved)
      : '压缩完成，输出 ' + formatSize(result.blob.size);
    liveRegion.textContent = text;
    compressedMeta.textContent =
      result.width + '×' + result.height + ' · ' + getExtension(settings.mimeType).toUpperCase();
    originalMeta.textContent = file.name;
    originalMeta.title = file.name;
    if (workspaceTitle) workspaceTitle.textContent = '正在压缩 · ' + file.name;
    statOriginal.textContent = formatSize(file.size);
    statCompressed.textContent = formatSize(result.blob.size);
    updateSavedStat(file.size, result.blob.size);
  }

  function showWorkspace() {
    document.body.classList.add('mode-workspace');
    dropSection.classList.add('hidden');
    workspace.classList.remove('hidden');
  }

  function resetWorkspace() {
    document.body.classList.remove('mode-workspace');
    clearTimeout(debounceTimer);
    revokeUrls();
    clearImageCache();
    originalFile = null;
    compressedBlob = null;
    if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }

    workspace.classList.add('hidden');
    dropSection.classList.remove('hidden');
    fileInput.value = '';
    downloadBtn.disabled = true;
    compareContainer.classList.remove('is-recompressing');
    if (recompressOverlay) recompressOverlay.classList.add('hidden');
    processing.classList.add('hidden');
    clearError();
    showWarnings([]);
    if (workspaceTitle) workspaceTitle.textContent = '';
    resetDownloadButton();
  }

  function resetDownloadButton() {
    clearTimeout(downloadFeedbackTimer);
    downloadBtn.classList.remove('is-success');
    if (downloadBtnLabel) downloadBtnLabel.textContent = '下载压缩图';
  }

  function showDownloadSuccess() {
    downloadBtn.classList.add('is-success');
    if (downloadBtnLabel) downloadBtnLabel.textContent = '已下载';
    clearTimeout(downloadFeedbackTimer);
    downloadFeedbackTimer = setTimeout(resetDownloadButton, 2000);
  }

  function setLoadingState(isRecompress, loading) {
    if (isRecompress) {
      compareContainer.classList.toggle('is-recompressing', loading);
      if (recompressOverlay) recompressOverlay.classList.toggle('hidden', !loading);
    } else {
      processing.classList.toggle('hidden', !loading);
    }
  }

  function runCompress(file, isRecompress) {
    var requestId = ++compressRequestId;
    var settings = getSettings();

    setLoadingState(isRecompress, true);
    if (!isRecompress) downloadBtn.disabled = true;
    clearError();

    var loadPromise = cachedImageData
      ? Promise.resolve(cachedImageData)
      : loadImageData(file).then(function (data) {
        cachedImageData = data;
        return data;
      });

    return loadPromise
      .then(function (imageData) {
        if (requestId !== compressRequestId) return null;
        showWarnings(getFormatWarnings(file, settings.mimeType));
        return compressImageData(imageData, settings);
      })
      .then(function (result) {
        if (!result || requestId !== compressRequestId) return;

        compressedBlob = result.blob;
        compressedImg.src = trackUrl(URL.createObjectURL(result.blob));

        if (!resizeObserver) {
          resizeObserver = syncCompareImages(compareContainer, originalImg);
        }

        announceResult(file, result, settings);
        downloadBtn.disabled = false;
      })
      .catch(function (err) {
        if (requestId !== compressRequestId) return;
        showError(err.message || '压缩失败，请调整参数后重试');
        if (!isRecompress && !originalFile) {
          resetWorkspace();
        } else {
          downloadBtn.disabled = !compressedBlob;
        }
      })
      .finally(function () {
        if (requestId === compressRequestId) {
          setLoadingState(isRecompress, false);
        }
      });
  }

  function handleNewFile(file) {
    if (!isImageFile(file)) {
      showError('请选择图片文件（JPG / PNG / WebP / GIF）');
      return;
    }

    compressRequestId++;
    clearTimeout(debounceTimer);
    revokeUrls();
    clearImageCache();
    originalFile = file;
    showWorkspace();
    clearError();
    showWarnings([]);
    if (workspaceTitle) workspaceTitle.textContent = '正在压缩 · ' + file.name;

    originalImg.src = trackUrl(URL.createObjectURL(file));
    runCompress(file, false);
  }

  function scheduleRecompress() {
    if (!originalFile) return;
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(function () {
      runCompress(originalFile, true);
    }, DEBOUNCE_MS);
  }

  // 拖拽上传
  ['dragenter', 'dragover'].forEach(function (ev) {
    dropZone.addEventListener(ev, function (e) {
      e.preventDefault();
      e.stopPropagation();
      dropZone.classList.add('dragover');
    });
  });

  ['dragleave', 'drop'].forEach(function (ev) {
    dropZone.addEventListener(ev, function (e) {
      e.preventDefault();
      e.stopPropagation();
      dropZone.classList.remove('dragover');
    });
  });

  dropZone.addEventListener('drop', function (e) {
    var file = e.dataTransfer.files[0];
    if (file) handleNewFile(file);
  });

  fileInput.addEventListener('change', function (e) {
    var file = e.target.files[0];
    if (file) handleNewFile(file);
  });

  qualitySlider.addEventListener('input', function () {
    qualityVal.textContent = qualitySlider.value + '%';
    qualitySlider.setAttribute('aria-valuenow', qualitySlider.value);
    qualitySlider.setAttribute('aria-valuetext', '压缩质量 ' + qualitySlider.value + '%');
    scheduleRecompress();
  });

  maxSizeSelect.addEventListener('change', scheduleRecompress);
  formatSelect.addEventListener('change', scheduleRecompress);

  downloadBtn.addEventListener('click', function () {
    if (!compressedBlob || !originalFile) return;
    var ext = getExtension(formatSelect.value);
    var baseName = originalFile.name.replace(/\.[^.]+$/, '');
    var a = document.createElement('a');
    a.href = URL.createObjectURL(compressedBlob);
    a.download = baseName + '_compressed.' + ext;
    a.click();
    URL.revokeObjectURL(a.href);
    showDownloadSuccess();
    liveRegion.textContent = '压缩图已下载';
  });

  resetBtn.addEventListener('click', resetWorkspace);

  initCompareSlider(compareContainer, compareBeforeWrap, compareSlider);

  detectWebpSupport().then(function (supported) {
    webpSupported = supported;
    if (!supported && webpOption) {
      webpOption.disabled = true;
      webpOption.textContent = 'WebP（浏览器不支持）';
      if (formatSelect.value === 'image/webp') {
        formatSelect.value = 'image/jpeg';
      }
    }
  });
})();
