import {
  recover,
  extractShares,
  parseShare,
  decryptPlan,
  tryParsePlan,
  tryUnwrapFile,
  isTextualMime,
  decodeBase64Text,
  decodeBase64Bytes,
  type EncryptedPlan,
  type FileEnvelope,
  type ParsedShare,
} from './recover';
import { decodeQrFromFile, isImageFile, startCameraScan, cameraScanSupported } from './qr';
import { playChime } from './tone';
import { Buffer } from 'buffer';

// Polyfill for libraries that expect global Buffer (shamir-secret-sharing, etc).
// Vite bundles this inline, so it lives inside the single HTML file.
(globalThis as any).Buffer = Buffer;

// ── Clickjacking guard ────────────────────────────────────────────────
//
// The usual defence, CSP `frame-ancestors 'none'`, only works as a real
// HTTP header: browsers ignore it in a <meta> policy, and GitHub Pages cannot
// set headers. So the CSP omits it (see vite.config.ts) and this check is the
// protection.
//
// If we are framed, refuse to run: blank the UI so no share or password can
// be typed into an embedded copy, and offer a link out. We deliberately do
// NOT navigate the top window — auto-escaping would make this file a
// redirect gadget for any page that embeds it. The user clicks, or not.
//
// Comparing window.self to window.top is safe cross-origin; only reading
// properties off top would throw.
if (window.self !== window.top) {
  const notice = document.createElement('main');
  notice.className = 'frame-block';

  const heading = document.createElement('h1');
  heading.textContent = 'seQRets Recover will not run inside a frame.';

  const detail = document.createElement('p');
  detail.textContent =
    'This page has been embedded in another site, so it has been disabled. ' +
    'Never type shares or a password into a recovery tool displayed inside ' +
    'another page. Open the real tool directly:';

  const link = document.createElement('a');
  link.href = 'https://seqrets.github.io/seQRets-Recover/';
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = 'seqrets.github.io/seQRets-Recover';

  notice.append(heading, detail, link);
  document.body.replaceChildren(notice);

  // Halt the module: nothing below this point wires up, so the recovery UI
  // never exists in a framed context.
  throw new Error('seQRets Recover refuses to run inside a frame.');
}

// ── DOM refs ──────────────────────────────────────────────────────────

const dropzone = document.getElementById('dropzone') as HTMLDivElement;
const fileInput = document.getElementById('file-input') as HTMLInputElement;
const shareTextarea = document.getElementById('share-textarea') as HTMLTextAreaElement;
const shareList = document.getElementById('share-list') as HTMLUListElement;
const setSummary = document.getElementById('set-summary') as HTMLDivElement;
const scanBtn = document.getElementById('scan-btn') as HTMLButtonElement;
const scanUnavailable = document.getElementById('scan-unavailable') as HTMLParagraphElement;
const pasteExpander = document.getElementById('paste-expander') as HTMLDetailsElement;
const scanModal = document.getElementById('scan-modal') as HTMLDivElement;
const scanModalBackdrop = document.getElementById('scan-modal-backdrop') as HTMLDivElement;
const scanVideo = document.getElementById('scan-video') as HTMLVideoElement;
const scanStatus = document.getElementById('scan-status') as HTMLDivElement;
const scanClose = document.getElementById('scan-close') as HTMLButtonElement;

const passwordInput = document.getElementById('password') as HTMLInputElement;
const togglePassword = document.getElementById('toggle-password') as HTMLButtonElement;

const keyfileInput = document.getElementById('keyfile-input') as HTMLInputElement;
const keyfileClear = document.getElementById('keyfile-clear') as HTMLButtonElement;
const keyfileName = document.getElementById('keyfile-name') as HTMLSpanElement;
const keyfilePlaceholder = document.getElementById('keyfile-placeholder') as HTMLSpanElement;
const keyfileDropzone = document.getElementById('keyfile-dropzone') as HTMLDivElement;

const recoverBtn = document.getElementById('recover-btn') as HTMLButtonElement;
const progress = document.getElementById('progress') as HTMLDivElement;
const progressText = document.getElementById('progress-text') as HTMLSpanElement;
const errorBox = document.getElementById('error') as HTMLDivElement;

const resultCard = document.getElementById('result-card') as HTMLElement;
const resultTitle = document.getElementById('result-title') as HTMLHeadingElement;
const resultLabel = document.getElementById('result-label') as HTMLDivElement;
const reveal = document.getElementById('reveal') as HTMLDivElement;
const revealContent = document.getElementById('reveal-content') as HTMLPreElement;
const revealOverlay = document.getElementById('reveal-overlay') as HTMLButtonElement;
const revealHide = document.getElementById('reveal-hide') as HTMLButtonElement;
const copyBtn = document.getElementById('copy-btn') as HTMLButtonElement;
const doneBtn = document.getElementById('done-btn') as HTMLButtonElement;
const downloadSlot = document.getElementById('download-slot') as HTMLDivElement;
const downloadLink = document.getElementById('download-link') as HTMLAnchorElement;

// ── Input state ───────────────────────────────────────────────────────
// The user provides EITHER a set of shares OR a single encrypted inheritance
// plan. They're mutually exclusive — dropping one clears the other. We
// auto-detect which is which from the input content.

const shares = new Set<string>();
let pendingPlan: EncryptedPlan | null = null;

function hasInput(): boolean {
  return shares.size > 0 || pendingPlan !== null;
}

function renderInputs() {
  shareList.innerHTML = '';

  if (pendingPlan) {
    const li = document.createElement('li');
    const chip = document.createElement('span');
    chip.className = 'share-chip plan-chip';
    chip.textContent = 'Plan';
    li.appendChild(chip);

    const preview = document.createElement('span');
    preview.className = 'share-preview';
    const approxBytes = Math.round(pendingPlan.data.length * 0.75);
    preview.textContent = `Encrypted inheritance plan (${approxBytes.toLocaleString()} bytes)`;
    li.appendChild(preview);

    const remove = document.createElement('button');
    remove.className = 'share-remove';
    remove.type = 'button';
    remove.textContent = 'Remove';
    remove.setAttribute('aria-label', 'Remove this plan');
    remove.addEventListener('click', () => {
      pendingPlan = null;
      renderInputs();
    });
    li.appendChild(remove);

    shareList.appendChild(li);
  } else {
    for (const share of shares) {
      const li = document.createElement('li');
      const chip = document.createElement('span');
      chip.className = 'share-chip';
      chip.textContent = 'Share';
      li.appendChild(chip);

      const preview = document.createElement('span');
      preview.className = 'share-preview';
      preview.textContent = previewShare(share);
      preview.title = share;
      li.appendChild(preview);

      const remove = document.createElement('button');
      remove.className = 'share-remove';
      remove.type = 'button';
      remove.textContent = 'Remove';
      remove.setAttribute('aria-label', 'Remove this share');
      remove.addEventListener('click', () => {
        shares.delete(share);
        renderInputs();
      });
      li.appendChild(remove);

      shareList.appendChild(li);
    }
  }

  recoverBtn.disabled = !hasInput();
  recoverBtn.textContent = pendingPlan ? 'Decrypt my plan' : 'Recover my secret';

  renderSetSummary();
}

// Group dropped shares by setId (first 8 chars of base64 salt — same
// derivation the main app uses) and show a per-set countdown when v1.11+
// shares carry threshold metadata. Falls back to a plain count for legacy
// shares with no metadata. Warns if shares span multiple sets, since they
// can't combine.
function renderSetSummary() {
  setSummary.innerHTML = '';

  if (pendingPlan || shares.size === 0) {
    setSummary.hidden = true;
    return;
  }

  const groups = new Map<string, ParsedShare[]>();
  for (const share of shares) {
    let parsed: ParsedShare;
    try {
      parsed = parseShare(share);
    } catch {
      // Malformed share — recover() will catch it on submit. Skip for summary.
      continue;
    }
    const setId = parsed.salt.slice(0, 8);
    let list = groups.get(setId);
    if (!list) {
      list = [];
      groups.set(setId, list);
    }
    list.push(parsed);
  }

  if (groups.size === 0) {
    setSummary.hidden = true;
    return;
  }

  setSummary.hidden = false;

  if (groups.size > 1) {
    const warn = document.createElement('div');
    warn.className = 'set-warning';
    warn.textContent =
      'Multiple sets detected. Only Qards from the same set can decrypt together — remove the ones from any sets you don\'t want.';
    setSummary.appendChild(warn);
  }

  for (const [setId, parsedList] of groups) {
    const dropped = parsedList.length;

    // If any share in the set carries threshold metadata, use it. They
    // should all agree (the main app generates them together); take the
    // first non-null we find.
    const withMeta = parsedList.find(p => p.threshold !== null);
    const threshold = withMeta?.threshold ?? null;
    const total = withMeta?.total ?? null;

    const row = document.createElement('div');
    row.className = 'set-row';

    const idEl = document.createElement('span');
    idEl.className = 'set-id';
    idEl.textContent = setId;

    if (threshold !== null) {
      const remaining = Math.max(0, threshold - dropped);
      const ready = remaining === 0;
      row.classList.add(ready ? 'is-complete' : 'is-incomplete');

      const totalText = total !== null ? ` (${total} total)` : '';
      const statusText = ready
        ? 'ready to recover'
        : `${remaining} more Qard${remaining === 1 ? '' : 's'} required`;

      // "Set ABC12345 — 2 of 3 added (5 total) · 1 more Qard required"
      row.append(
        'Set ', idEl,
        ` — ${dropped} of ${threshold} added${totalText} · `,
      );
      const status = document.createElement('span');
      status.className = 'set-status';
      status.textContent = statusText;
      row.appendChild(status);
    } else {
      // Legacy share with no metadata — show a plain count, no countdown.
      row.append(
        'Set ', idEl,
        ` — ${dropped} Qard${dropped === 1 ? '' : 's'} added`,
      );
    }

    setSummary.appendChild(row);
  }
}

function previewShare(share: string): string {
  const parts = share.split('|');
  if (parts.length < 3) return share.slice(0, 40) + '…';
  const data = parts[2];
  return `seQRets|…|${data.slice(0, 10)}…${data.slice(-6)}`;
}

function addInput(input: string) {
  const trimmed = input.trim();
  if (!trimmed) return;

  // Try parsing as an encrypted inheritance plan first — its JSON shape is
  // unambiguous and doesn't overlap with a share string.
  const plan = tryParsePlan(trimmed);
  if (plan) {
    shares.clear();
    pendingPlan = plan;
    clearError();
    renderInputs();
    playChime();
    return;
  }

  // Otherwise, extract shares.
  const found = extractShares(trimmed);
  if (!found.length) {
    showError('We did not find any seQRets shares or an inheritance plan in that input. A share starts with "seQRets|"; a plan is a JSON file with "salt" and "data" fields.');
    return;
  }
  pendingPlan = null;
  const sizeBefore = shares.size;
  for (const s of found) shares.add(s);
  clearError();
  renderInputs();
  if (shares.size > sizeBefore) playChime();
}

// ── Drag and drop ─────────────────────────────────────────────────────

dropzone.addEventListener('click', () => fileInput.click());
dropzone.addEventListener('keydown', e => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    fileInput.click();
  }
});

['dragenter', 'dragover'].forEach(evt => {
  dropzone.addEventListener(evt, e => {
    e.preventDefault();
    dropzone.classList.add('is-dragging');
  });
});

['dragleave', 'drop'].forEach(evt => {
  dropzone.addEventListener(evt, e => {
    e.preventDefault();
    dropzone.classList.remove('is-dragging');
  });
});

dropzone.addEventListener('drop', async e => {
  const files = e.dataTransfer?.files;
  if (!files) return;
  await readFiles(Array.from(files));
});

fileInput.addEventListener('change', async () => {
  if (!fileInput.files) return;
  await readFiles(Array.from(fileInput.files));
  fileInput.value = '';
});

async function readFiles(files: File[]) {
  for (const file of files) {
    try {
      if (isImageFile(file)) {
        const decoded = await decodeQrFromFile(file);
        addInput(decoded);
      } else {
        const text = await file.text();
        addInput(text);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : `Could not read the file "${file.name}".`;
      showError(msg);
      // If we failed on an image, make the paste fallback obviously available
      // so the user doesn't have to hunt for it.
      if (isImageFile(file)) {
        pasteExpander.open = true;
        pasteExpander.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }
  }
}

// ── Camera scan ───────────────────────────────────────────────────────

if (cameraScanSupported()) {
  scanBtn.hidden = false;
} else {
  scanUnavailable.hidden = false;
}

let activeScan: { stop: () => void } | null = null;

function closeScanModal() {
  if (activeScan) {
    try { activeScan.stop(); } catch { /* ignore */ }
    activeScan = null;
  }
  // Defensive: stop any leftover media tracks on the video element.
  const stream = scanVideo.srcObject as MediaStream | null;
  if (stream) {
    for (const track of stream.getTracks()) track.stop();
    scanVideo.srcObject = null;
  }
  scanModal.hidden = true;
  scanStatus.classList.remove('is-error');
  scanStatus.textContent = '';
}

async function openScanModal() {
  clearError();
  scanModal.hidden = false;
  scanStatus.classList.remove('is-error');
  scanStatus.textContent = 'Starting camera…';

  try {
    activeScan = await startCameraScan(
      scanVideo,
      text => {
        // Got a decode. Close the modal and feed the text into the normal pipeline.
        closeScanModal();
        addInput(text);
      },
      err => {
        scanStatus.classList.add('is-error');
        scanStatus.textContent = err.message;
      },
    );
    scanStatus.textContent = 'Looking for a QR code…';
  } catch (err) {
    scanStatus.classList.add('is-error');
    scanStatus.textContent =
      err instanceof Error ? err.message : 'Could not start the camera.';
  }
}

scanBtn.addEventListener('click', openScanModal);
scanClose.addEventListener('click', closeScanModal);
scanModalBackdrop.addEventListener('click', closeScanModal);
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && !scanModal.hidden) closeScanModal();
});

// ── Textarea paste ────────────────────────────────────────────────────

shareTextarea.addEventListener('paste', e => {
  const text = e.clipboardData?.getData('text');
  if (text) {
    e.preventDefault();
    addInput(text);
    shareTextarea.value = '';
  }
});

shareTextarea.addEventListener('blur', () => {
  if (shareTextarea.value.trim()) {
    addInput(shareTextarea.value);
    shareTextarea.value = '';
  }
});

// ── Password toggle ───────────────────────────────────────────────────

togglePassword.addEventListener('click', () => {
  const isPw = passwordInput.type === 'password';
  passwordInput.type = isPw ? 'text' : 'password';
  togglePassword.textContent = isPw ? 'Hide' : 'Show';
  togglePassword.setAttribute('aria-label', isPw ? 'Hide password' : 'Show password');
});

// ── Keyfile ───────────────────────────────────────────────────────────

let keyfileB64: string | undefined;

async function setKeyfile(file: File) {
  const buf = new Uint8Array(await file.arrayBuffer());
  keyfileB64 = Buffer.from(buf).toString('base64');
  keyfileName.textContent = `${file.name} (${buf.length.toLocaleString()} bytes)`;
  keyfileName.hidden = false;
  keyfilePlaceholder.hidden = true;
  keyfileDropzone.classList.add('has-file');
  keyfileClear.hidden = false;
  // Same audible "got it" feedback the share/plan paths give.
  playChime();
}

function clearKeyfile() {
  keyfileB64 = undefined;
  keyfileInput.value = '';
  keyfileName.textContent = '';
  keyfileName.hidden = true;
  keyfilePlaceholder.hidden = false;
  keyfileDropzone.classList.remove('has-file');
  keyfileClear.hidden = true;
}

keyfileDropzone.addEventListener('click', () => keyfileInput.click());
keyfileDropzone.addEventListener('keydown', e => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    keyfileInput.click();
  }
});

['dragenter', 'dragover'].forEach(evt => {
  keyfileDropzone.addEventListener(evt, e => {
    e.preventDefault();
    e.stopPropagation();
    keyfileDropzone.classList.add('is-dragging');
  });
});

['dragleave', 'drop'].forEach(evt => {
  keyfileDropzone.addEventListener(evt, e => {
    e.preventDefault();
    e.stopPropagation();
    keyfileDropzone.classList.remove('is-dragging');
  });
});

keyfileDropzone.addEventListener('drop', async e => {
  const file = e.dataTransfer?.files?.[0];
  if (!file) return;
  try {
    await setKeyfile(file);
  } catch (err) {
    showError(err instanceof Error ? err.message : `Could not read keyfile "${file.name}".`);
  }
});

keyfileInput.addEventListener('change', async () => {
  const file = keyfileInput.files?.[0];
  if (!file) {
    clearKeyfile();
    return;
  }
  try {
    await setKeyfile(file);
  } catch (err) {
    showError(err instanceof Error ? err.message : `Could not read keyfile "${file.name}".`);
  }
});

keyfileClear.addEventListener('click', e => {
  // Prevent the click from bubbling up to the dropzone and reopening the picker.
  e.stopPropagation();
  clearKeyfile();
});

// ── Error / progress ──────────────────────────────────────────────────

function showError(msg: string) {
  errorBox.textContent = msg;
  errorBox.hidden = false;
}

function clearError() {
  errorBox.hidden = true;
  errorBox.textContent = '';
}

function setProgress(text: string | null) {
  if (text === null) {
    progress.hidden = true;
    return;
  }
  progress.hidden = false;
  progressText.textContent = text;
}

// ── Recover ───────────────────────────────────────────────────────────

recoverBtn.addEventListener('click', async () => {
  clearError();
  if (!hasInput()) {
    showError('Please add your shares or inheritance plan first.');
    return;
  }
  if (!passwordInput.value) {
    showError('Please enter your password.');
    return;
  }

  recoverBtn.disabled = true;
  setProgress('Starting…');

  try {
    if (pendingPlan) {
      const plan = await decryptPlan(
        pendingPlan,
        passwordInput.value,
        keyfileB64,
        stage => setProgress(`${stage}…`),
      );
      setProgress(null);
      passwordInput.value = '';
      if (togglePassword.textContent === 'Hide') {
        passwordInput.type = 'password';
        togglePassword.textContent = 'Show';
      }
      const envelope = tryUnwrapFile(plan);
      if (envelope) {
        showFileResult(envelope);
      } else {
        showPlanResult(plan);
      }
      startIdleTimers();
    } else {
      const result = await recover(
        Array.from(shares),
        passwordInput.value,
        keyfileB64,
        stage => setProgress(`${stage}…`),
      );
      setProgress(null);
      passwordInput.value = '';
      if (togglePassword.textContent === 'Hide') {
        passwordInput.type = 'password';
        togglePassword.textContent = 'Show';
      }
      showResult(result);
      startIdleTimers();
    }
  } catch (err) {
    setProgress(null);
    showError(err instanceof Error ? err.message : 'Something went wrong. Please try again.');
  } finally {
    recoverBtn.disabled = !hasInput();
  }
});

// ── Result ────────────────────────────────────────────────────────────

function showResult(result: { secret: string; label?: string }) {
  resultTitle.textContent = 'Your secret is ready.';
  revealContent.textContent = result.secret;
  if (result.label) {
    resultLabel.textContent = `Label: ${result.label}`;
    resultLabel.hidden = false;
  } else {
    resultLabel.hidden = true;
  }
  setRevealed(false);
  resultCard.hidden = false;
  downloadSlot.hidden = true;
  resultCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function showPlanResult(plan: unknown) {
  resultTitle.textContent = 'Your inheritance plan is ready.';
  revealContent.textContent = JSON.stringify(plan, null, 2);
  resultLabel.textContent = 'DECRYPTED INHERITANCE PLAN';
  resultLabel.hidden = false;
  setRevealed(false);
  resultCard.hidden = false;
  downloadSlot.hidden = true;
  resultCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

let activeBlobUrl: string | null = null;

function showFileResult(file: FileEnvelope) {
  resultTitle.textContent = 'Your decrypted file is ready.';
  resultLabel.textContent = `FILE: ${file.fileName}`;
  resultLabel.hidden = false;

  if (isTextualMime(file.fileType)) {
    revealContent.textContent = decodeBase64Text(file.fileContent);
  } else {
    revealContent.textContent = `[ ${file.fileType || 'binary file'} — ${file.fileName} ]\n\nThis file is not plain text. Click the download button below to save it to your computer, then open it with the appropriate application.`;
  }

  if (activeBlobUrl) {
    URL.revokeObjectURL(activeBlobUrl);
    activeBlobUrl = null;
  }
  const bytes = decodeBase64Bytes(file.fileContent);
  const blob = new Blob([bytes], { type: file.fileType || 'application/octet-stream' });
  activeBlobUrl = URL.createObjectURL(blob);
  downloadLink.href = activeBlobUrl;
  downloadLink.download = file.fileName;
  downloadLink.textContent = `Download "${file.fileName}"`;
  downloadSlot.hidden = false;

  setRevealed(false);
  resultCard.hidden = false;
  resultCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// Single source of truth for the reveal state. Keeps the floating Hide
// button (now in the action row) in sync with the blur/unblur class.
function setRevealed(on: boolean) {
  reveal.classList.toggle('is-revealed', on);
  revealHide.hidden = !on;
}

revealOverlay.addEventListener('click', () => setRevealed(true));
revealHide.addEventListener('click', () => setRevealed(false));

const CLIPBOARD_CLEAR_MS = 30_000;
let clipboardClearTimer: number | undefined;

copyBtn.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(revealContent.textContent || '');
    if (clipboardClearTimer) window.clearTimeout(clipboardClearTimer);

    let remaining = Math.round(CLIPBOARD_CLEAR_MS / 1000);
    copyBtn.textContent = `Copied — clears in ${remaining}s`;
    const tick = window.setInterval(() => {
      remaining -= 1;
      if (remaining > 0) copyBtn.textContent = `Copied — clears in ${remaining}s`;
    }, 1000);

    clipboardClearTimer = window.setTimeout(async () => {
      window.clearInterval(tick);
      try {
        await navigator.clipboard.writeText(' ');
      } catch {
        // Browsers require focus to write to the clipboard. If the user has switched
        // windows, this silently fails — nothing we can do. The notice below the
        // button warns them about this.
      }
      copyBtn.textContent = 'Copy to clipboard';
    }, CLIPBOARD_CLEAR_MS);
  } catch {
    showError('Could not copy to clipboard. Your browser may have blocked it — select the text manually instead.');
  }
});

function clearEverything() {
  shares.clear();
  pendingPlan = null;
  renderInputs();
  passwordInput.value = '';
  clearKeyfile();
  revealContent.textContent = '';
  setRevealed(false);
  resultCard.hidden = true;
  downloadSlot.hidden = true;
  if (activeBlobUrl) {
    URL.revokeObjectURL(activeBlobUrl);
    activeBlobUrl = null;
  }
  downloadLink.removeAttribute('href');
  clearError();
  stopIdleTimers();
  if (clipboardClearTimer) {
    window.clearTimeout(clipboardClearTimer);
    clipboardClearTimer = undefined;
  }
  copyBtn.textContent = 'Copy to clipboard';
}

doneBtn.addEventListener('click', () => {
  clearEverything();
  window.scrollTo({ top: 0, behavior: 'smooth' });
});

// ── Idle timers ───────────────────────────────────────────────────────
// Auto-blur the secret after 2 min of no interaction, clear everything after 10 min.
// Only active while the result card is showing.

const IDLE_BLUR_MS = 2 * 60_000;
const IDLE_CLEAR_MS = 10 * 60_000;
let idleBlurTimer: number | undefined;
let idleClearTimer: number | undefined;

function stopIdleTimers() {
  if (idleBlurTimer) window.clearTimeout(idleBlurTimer);
  if (idleClearTimer) window.clearTimeout(idleClearTimer);
  idleBlurTimer = undefined;
  idleClearTimer = undefined;
}

function startIdleTimers() {
  stopIdleTimers();
  idleBlurTimer = window.setTimeout(() => {
    setRevealed(false);
  }, IDLE_BLUR_MS);
  idleClearTimer = window.setTimeout(() => {
    clearEverything();
  }, IDLE_CLEAR_MS);
}

['mousedown', 'keydown', 'touchstart'].forEach(evt => {
  document.addEventListener(evt, () => {
    if (!resultCard.hidden) startIdleTimers();
  }, { passive: true });
});

// ── Init ──────────────────────────────────────────────────────────────

renderInputs();
