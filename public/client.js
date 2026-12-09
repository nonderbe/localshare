console.log('client.js loaded successfully');

let ws;
let myId;
let sharedFilesMap = new Map();
let isDownloading = false;
let isSharing = true;
const transfers = new Map(); // Track transfers: { fileId: { fileName, totalSize, receivedSize/sentSize, ..., progressBarId, direction } }
const downloadQueue = [];
let downloadCounter = 0;
let files = [];

// Connections to peers we're downloading FROM (we sent the offer).
const outgoingConnections = new Map(); // peerId -> { pc, dc, pendingCandidates, fileId }
// Connections to peers who are downloading FROM us (they sent the offer).
const incomingConnections = new Map(); // peerId -> { pc, dc, pendingCandidates, sendFileIds }

// Text sharing: id -> { text, ownerId, timestamp, label, length }. Full text content
// never touches the server -- only the label/length metadata does (see shareText()).
let sharedTextsMap = new Map();
let textCounter = 0;
let lastSharedTexts = [];
// Full content of others' text items we've already fetched P2P, keyed by id -- once
// present here the item is rendered in full instead of behind its label, and repeat
// copies are served from this cache instead of re-fetching.
const revealedTexts = new Map();

// Separate connection maps for text fetches, kept fully independent from the file
// transfer connections above so a text Copy never tears down an in-flight file
// download to/from the same peer (or vice versa).
const outgoingTextConnections = new Map(); // peerId -> { pc, dc, pendingCandidates, textId }
const incomingTextConnections = new Map(); // peerId -> { pc, dc, pendingCandidates }

const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
const hostname = window.location.hostname;
const serverUrl = `${protocol}//${hostname}`;
console.log(`WebSocket URL: ${serverUrl}`);

// Create a unique progress bar for a file transfer
function createProgressBar(fileId, fileName, direction) {
  const container = document.getElementById('progressContainer');
  const barId = `progress-${fileId}`;

  const bar = document.createElement('div');
  bar.id = barId;
  bar.className = 'progress-bar';

  const fill = document.createElement('div');
  fill.id = `${barId}-fill`;
  fill.className = 'progress-fill';

  const text = document.createElement('span');
  text.id = `${barId}-text`;
  text.className = `progress-text ${direction}`;
  text.textContent = `${direction === 'send' ? 'Sending' : 'Preparing to receive'} ${fileName}`;

  bar.append(fill, text);
  container.appendChild(bar);
  return barId;
}

// Update progress for a specific file transfer
function updateProgress(fileId, percentage, message, direction) {
  const progressBar = document.getElementById(`progress-${fileId}`);
  const progressFill = document.getElementById(`progress-${fileId}-fill`);
  const progressText = document.getElementById(`progress-${fileId}-text`);

  if (!progressBar || !progressFill || !progressText) {
    console.error('Progress elements not found for fileId:', fileId);
    return;
  }

  const safePercentage = isNaN(percentage) || percentage < 0 ? 0 : Math.min(percentage, 100);
  console.log(`Updating progress for ${fileId}: ${safePercentage}% - ${message}`);

  progressBar.style.display = 'block';
  progressBar.style.visibility = 'visible';
  progressBar.style.opacity = '1';
  progressFill.style.width = `${safePercentage}%`;
  if (direction === 'setup') {
    progressText.textContent = message; // WebRTC setup messages
  } else {
    progressText.textContent = `${direction === 'send' ? 'Sending' : 'Receiving'} ${transfers.get(fileId)?.fileName || 'File'} at ${Math.round(safePercentage)}%`;
  }

  if (safePercentage >= 100 && direction !== 'setup') {
    setTimeout(() => {
      progressBar.remove();
      transfers.delete(fileId);
      console.log(`Removed progress bar for ${fileId}`);
    }, 1000);
  }
}

// Remove a transfer's bookkeeping and its progress bar, regardless of how it ended.
function cleanupTransfer(fileId) {
  transfers.delete(fileId);
  const progressBar = document.getElementById(`progress-${fileId}`);
  if (progressBar) progressBar.remove();
}

function closeConnectionObjects(conn) {
  try { conn.dc?.close(); } catch (err) { /* already closed */ }
  try { conn.pc?.close(); } catch (err) { /* already closed */ }
}

// A download that makes no progress for this long is abandoned and retried, so
// one lost signal or a connection that never opens can't block the queue.
const DOWNLOAD_SETUP_TIMEOUT = 15 * 1000; // until the sender announces the file
const DOWNLOAD_STALL_TIMEOUT = 20 * 1000; // between chunks once it's flowing
const MAX_DOWNLOAD_ATTEMPTS = 3;

// Closes an outgoing connection and drops it from the map, without touching
// its download or the queue. Safe to call repeatedly and from stale handlers:
// the map is only changed if it still points at this exact connection.
function detachOutgoing(peerId, conn) {
  clearInterval(conn.watchdog);
  conn.watchdog = null;
  closeConnectionObjects(conn);
  if (outgoingConnections.get(peerId) === conn) {
    outgoingConnections.delete(peerId);
  }
}

// Tear down an outgoing (we-are-downloading) connection that failed, closed
// or stalled. If it still owned a download, that download is retried (while
// the file is still shared) or reported as failed, and the queue moves on.
function teardownOutgoing(peerId, conn) {
  detachOutgoing(peerId, conn);
  const job = conn.job;
  if (!job) return;
  conn.job = null;
  conn.fileId = null;
  const stillShared = files.some(f => f.ownerId === job.ownerId && f.name === job.fileName);
  if (stillShared && job.attempts < MAX_DOWNLOAD_ATTEMPTS) {
    cleanupTransfer(job.fileId);
    downloadQueue.unshift({ ownerId: job.ownerId, fileName: job.fileName, attempts: job.attempts });
  } else {
    failTransfer(job.fileId, `Couldn't download ${job.fileName}. Please try again.`);
  }
  isDownloading = false;
  processDownloadQueue();
}

// Leaves a failed transfer's bar up for a moment with an explanation.
function failTransfer(fileId, message) {
  transfers.delete(fileId);
  const progressText = document.getElementById(`progress-${fileId}-text`);
  if (!progressText) return;
  progressText.textContent = message;
  setTimeout(() => document.getElementById(`progress-${fileId}`)?.remove(), 5000);
}

// Tear down an incoming (peer-is-downloading-from-us) connection. Same safety properties.
function teardownIncoming(peerId, conn) {
  closeConnectionObjects(conn);
  if (incomingConnections.get(peerId) === conn) {
    incomingConnections.delete(peerId);
  }
  if (conn.sendFileIds && conn.sendFileIds.size > 0) {
    conn.sendFileIds.forEach(fileId => cleanupTransfer(fileId));
    conn.sendFileIds.clear();
  }
}

// Closes a text connection's data channel first, only closing the peer connection
// once that channel's own closing handshake has completed (or immediately if there's
// no channel to wait on). Closing the peer connection right away, before the data
// channel's SCTP stream-reset finishes, is what was surfacing as an RTCErrorEvent on
// the other peer's channel -- waiting for it lets both sides close cleanly.
function closeTextConnectionGracefully(conn) {
  const { pc, dc } = conn;
  if (!dc || dc.readyState === 'closed') {
    try { pc?.close(); } catch (err) { /* already closed */ }
    return;
  }
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    try { pc.close(); } catch (err) { /* already closed */ }
  };
  dc.onclose = finish;
  setTimeout(finish, 2000); // safety net in case the channel never reports closed
  try {
    dc.close();
  } catch (err) {
    finish();
  }
}

function teardownOutgoingText(peerId, conn) {
  if (outgoingTextConnections.get(peerId) === conn) {
    outgoingTextConnections.delete(peerId);
  }
  closeTextConnectionGracefully(conn);
}

function teardownIncomingText(peerId, conn) {
  if (incomingTextConnections.get(peerId) === conn) {
    incomingTextConnections.delete(peerId);
  }
  closeTextConnectionGracefully(conn);
}

document.addEventListener('DOMContentLoaded', () => {
  const deviceDragDropArea = document.getElementById('deviceDragDropArea');
  const deviceFilesList = document.getElementById('deviceFiles');
  const otherFilesList = document.getElementById('otherFiles');

  if ('ontouchstart' in window || navigator.maxTouchPoints) {
    deviceDragDropArea.style.pointerEvents = 'none';
    document.querySelector('.drag-text').textContent = 'Select files using the button above';
  } else {
    ['dragenter', 'dragover', 'dragleave', 'drop'].forEach(eventName => {
      deviceDragDropArea.addEventListener(eventName, preventDefaults, false);
    });

    function preventDefaults(e) {
      e.preventDefault();
      e.stopPropagation();
    }

    deviceDragDropArea.addEventListener('dragenter', () => deviceDragDropArea.classList.add('dragover'));
    deviceDragDropArea.addEventListener('dragover', () => deviceDragDropArea.classList.add('dragover'));
    deviceDragDropArea.addEventListener('dragleave', () => deviceDragDropArea.classList.remove('dragover'));
    deviceDragDropArea.addEventListener('drop', (e) => {
      deviceDragDropArea.classList.remove('dragover');
      const files = e.dataTransfer.files;
      handleLocalFiles(files);
    });

    deviceDragDropArea.addEventListener('click', () => {
      document.getElementById('fileInput').click();
    });
  }

  document.getElementById('fileInput').addEventListener('change', (e) => {
    handleLocalFiles(e.target.files);
  });

  document.getElementById('folderInput').addEventListener('change', (e) => {
    handleLocalFiles(e.target.files);
  });

  document.getElementById('downloadSelected')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const checkboxes = otherFilesList.querySelectorAll('input[type="checkbox"]:checked');
    if (checkboxes.length === 0) {
      console.log('No files selected for download');
      return;
    }
    console.log(`Starting download of ${checkboxes.length} file${checkboxes.length > 1 ? 's' : ''}`);
    checkboxes.forEach(checkbox => {
      const fileName = checkbox.dataset.fileName;
      const fileOwner = checkbox.dataset.ownerId;
      if (fileOwner) {
        downloadQueue.push({ ownerId: fileOwner, fileName });
      } else {
        console.error(`Owner not found for file: ${fileName}`);
      }
    });
    processDownloadQueue();
  });

  document.getElementById('selectAllCheckbox')?.addEventListener('change', (e) => {
    e.stopPropagation();
    const isChecked = e.target.checked;
    const checkboxes = otherFilesList.querySelectorAll('input[type="checkbox"]');
    checkboxes.forEach(checkbox => checkbox.checked = isChecked);
  });

  function handleLocalFiles(fileList) {
    isSharing = true; // adding files after "Stop sharing" shares again
    Array.from(fileList).forEach(file => {
      sharedFilesMap.set(file.name, { file, ownerId: myId });
    });
    updateFileLists(files);
    // Announce once for the whole batch, not once per file (a folder of hundreds of
    // files would otherwise re-send the full, growing file list on every iteration).
    shareFilesToNetwork();
  }
});

function processDownloadQueue() {
  if (isDownloading || downloadQueue.length === 0) return;

  const { ownerId, fileName, attempts = 0 } = downloadQueue.shift();
  const fileId = `${Date.now()}-${++downloadCounter}-${fileName}`; // Unique fileId
  // A file whose owner left (or stopped sharing it) fails straight away, rather
  // than each one waiting out the setup timeout.
  if (!files.some(f => f.ownerId === ownerId && f.name === fileName)) {
    createProgressBar(fileId, fileName, 'receive');
    failTransfer(fileId, `${fileName} is no longer shared.`);
    processDownloadQueue();
    return;
  }

  isDownloading = true;
  const job = { ownerId, fileName, fileId, attempts: attempts + 1 };
  transfers.set(fileId, {
    fileName,
    totalSize: 0,
    receivedSize: 0,
    pendingChunks: [],
    pendingBytes: 0,
    blobParts: [],
    progressBarId: createProgressBar(fileId, fileName, 'receive'),
    direction: 'receive'
  });
  const verb = job.attempts > 1 ? `Retrying (${job.attempts}/${MAX_DOWNLOAD_ATTEMPTS})` : 'Starting';
  updateProgress(fileId, 0, `${verb} download of ${fileName}...`, 'setup');
  requestFile(job);
}

async function registerDevice() {
  document.getElementById('deviceCount').textContent = 'Connecting...';

  console.log(`Attempting to connect to WebSocket at: ${serverUrl}`);
  ws = new WebSocket(serverUrl);

  ws.onopen = () => {
    console.log('WebSocket connected successfully');
    ws.send(JSON.stringify({ type: 'register', linkToken }));
    updateDeviceCount(1);
    checkFolderSupport();
    // Re-share all files in sharedFilesMap on reconnect
    if (sharedFilesMap.size > 0) {
      shareFilesToNetwork();
    }
    // Re-share all locally-owned text items on reconnect (mirrors file re-share above)
    Array.from(sharedTextsMap.entries())
      .filter(([, t]) => t.ownerId === myId)
      .forEach(([id, t]) => {
        ws.send(JSON.stringify({ type: 'shareText', id, label: t.label, length: t.length, timestamp: t.timestamp }));
      });
  };

  ws.onerror = (error) => {
    console.error('WebSocket error:', error);
    document.getElementById('deviceCount').textContent = 'Live device sync unavailable right now — you can still browse LocalShare below.';
  };

  ws.onclose = (event) => {
    console.log('WebSocket closed:', event);
    document.getElementById('deviceCount').textContent = 'Reconnecting to nearby devices...';
    setTimeout(registerDevice, 2000);
  };

  ws.onmessage = handleMessage;
}

function checkFolderSupport() {
  const folderInput = document.getElementById('folderInput');
  if (!('webkitdirectory' in folderInput)) {
    document.getElementById('fallbackMessage').style.display = 'block';
    folderInput.style.display = 'none';
  }
}

function handleMessage(event) {
  const data = JSON.parse(event.data);
  console.log('Received from server:', data);
  if (data.type === 'register') {
    myId = data.clientId;
  } else if (data.type === 'update') {
    console.log('Processing update - Device count:', data.deviceCount, 'Files:', data.sharedFiles, 'Texts:', data.sharedTexts);
    updateDeviceCount(data.deviceCount);
    updateFileLists(data.sharedFiles);
    updateTextLists(data.sharedTexts || []);
    updateNetwork(data.network, data.links || [], data.linkRequests || []);
  } else if (data.type === 'linkStatus') {
    handleLinkStatus(data);
  } else if (data.type === 'signal') {
    if (data.kind === 'text') {
      handleTextSignal(data);
    } else {
      handleSignal(data);
    }
  }
}

function updateDeviceCount(count) {
  document.getElementById('deviceCount').textContent =
    `${count} device${count === 1 ? '' : 's'} connected`;
}

// Network linking: the chip shows which network (IPv4 address or IPv6 /64)
// this device is grouped by. A device on IPv4 can ask to join an IPv6
// network, which a device on that network has to approve. See network.js.
let linkDeadlines = []; // [{ id, display, deadline }] for the countdown
let pendingLink = null; // { code, deadline } while a request awaits approval
let shownRequestIds = '';

// Random per-tab secret identifying this device in a link. It survives a
// reload (sessionStorage) but is never shown to anyone else.
const linkToken = (() => {
  const create = () => (crypto.randomUUID
    ? crypto.randomUUID()
    : Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join(''));
  try {
    let token = sessionStorage.getItem('localshare-link-token');
    if (!token) {
      token = create();
      sessionStorage.setItem('localshare-link-token', token);
    }
    return token;
  } catch (err) {
    return create();
  }
})();

// Sends a message if the connection is up; returns whether it was sent.
function sendToServer(message) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify(message));
  return true;
}

function updateNetwork(network, links, linkRequests) {
  const chip = document.getElementById('networkChip');
  if (!network) {
    chip.hidden = true;
    closeNetworkPanel();
  } else {
    chip.hidden = false;
    document.getElementById('networkChipFamily').textContent = network.family;
    document.getElementById('networkChipAddress').textContent = network.short;
    document.getElementById('networkChipCode').hidden = !network.code;
    document.getElementById('networkChipCodeValue').textContent = network.code || '';
    chip.classList.toggle('has-code', !!network.code);
    document.getElementById('networkAddress').textContent = network.display;
    const isV4 = network.family === 'IPv4';
    document.getElementById('networkHintFromV6').hidden = isV4;
    document.getElementById('networkHintFromV4').hidden = !isV4;
    document.getElementById('networkLinkSection').hidden = !isV4;
    document.getElementById('networkCodeSection').hidden = !network.code;
    document.getElementById('networkCode').textContent = network.code || '';
  }

  const now = Date.now();
  // The requester isn't told which network a code belongs to, so a request
  // counts as answered once a link turns up that wasn't there before.
  const knownIds = new Set(linkDeadlines.map(link => link.id));
  if (pendingLink && links.some(link => !knownIds.has(link.id))) {
    pendingLink = null;
    setLinkStatus('');
  }
  linkDeadlines = links.map(link => ({ id: link.id, display: link.display, deadline: now + link.expiresIn }));
  renderNetworkLinks();
  renderLinkRequests(linkRequests);
}

// Also runs on a timer, to tick the countdown down and to clear the
// "request sent" note once the request has expired unanswered.
function renderNetworkLinks() {
  const now = Date.now();
  if (pendingLink && pendingLink.deadline <= now) {
    pendingLink = null;
    setLinkStatus('No answer in time. Check the code and try again.', true);
  }

  const container = document.getElementById('networkLinks');
  container.replaceChildren();
  linkDeadlines.filter(link => link.deadline > now).forEach(link => {
    const item = document.createElement('div');
    item.className = 'network-link-item';

    const badge = document.createElement('span');
    badge.className = 'network-link-badge';
    const dot = document.createElement('span');
    dot.className = 'network-dot';
    const address = document.createElement('span');
    address.className = 'network-mono';
    address.textContent = link.display;
    badge.append(dot, 'Linked with ', address);

    const time = document.createElement('span');
    time.className = 'network-link-time';
    const minutes = Math.ceil((link.deadline - now) / 60000);
    time.textContent = `${minutes} min left`;

    const unlink = document.createElement('button');
    unlink.type = 'button';
    unlink.className = 'network-text-btn';
    unlink.textContent = 'Unlink';
    unlink.onclick = () => sendToServer({ type: 'unlink', linkId: link.id });

    item.append(badge, time, unlink);
    container.appendChild(item);
  });
}

function renderLinkRequests(linkRequests) {
  // Only rebuild when the set of requests changes, so screen readers don't
  // re-announce the banner on every unrelated update.
  const ids = linkRequests.map(request => request.id).join(',');
  if (ids === shownRequestIds) return;
  shownRequestIds = ids;

  const container = document.getElementById('linkRequests');
  container.replaceChildren();
  linkRequests.forEach(request => {
    const banner = document.createElement('div');
    banner.className = 'link-request';
    banner.setAttribute('role', 'alert');

    const message = document.createElement('span');
    const address = document.createElement('span');
    address.className = 'network-mono';
    address.textContent = request.from;
    message.append('A device at ', address, ' wants to join your network for 1 hour.');

    const actions = document.createElement('span');
    actions.className = 'link-request-actions';
    const respond = (allow) => {
      if (sendToServer({ type: 'linkRespond', requestId: request.id, allow })) banner.remove();
    };
    const allow = document.createElement('button');
    allow.type = 'button';
    allow.className = 'network-btn network-btn-primary';
    allow.textContent = 'Allow';
    allow.onclick = () => respond(true);
    const ignore = document.createElement('button');
    ignore.type = 'button';
    ignore.className = 'network-btn network-btn-ghost';
    ignore.textContent = 'Ignore';
    ignore.onclick = () => respond(false);
    actions.append(allow, ignore);

    banner.append(message, actions);
    container.appendChild(banner);
  });
}

function handleLinkStatus(data) {
  if (data.status === 'sent') {
    pendingLink = { code: data.message, deadline: Date.now() + data.expiresIn };
    document.getElementById('networkLinkInput').value = '';
    setLinkStatus(`Request sent with code ${data.message}. Tap Allow on the other device within 2 minutes.`);
  } else {
    pendingLink = null;
    setLinkStatus(data.message, true);
  }
}

function setLinkStatus(text, isError = false) {
  const status = document.getElementById('networkLinkStatus');
  status.textContent = text;
  status.hidden = !text;
  status.classList.toggle('error', isError);
}

function openNetworkPanel() {
  document.getElementById('networkPanel').hidden = false;
  document.getElementById('networkChip').setAttribute('aria-expanded', 'true');
}

function closeNetworkPanel() {
  document.getElementById('networkPanel').hidden = true;
  document.getElementById('networkChip').setAttribute('aria-expanded', 'false');
}

document.addEventListener('DOMContentLoaded', () => {
  const chip = document.getElementById('networkChip');
  const panel = document.getElementById('networkPanel');

  chip.addEventListener('click', () => {
    if (panel.hidden) openNetworkPanel(); else closeNetworkPanel();
  });
  document.addEventListener('click', (e) => {
    if (!panel.hidden && !panel.contains(e.target) && !chip.contains(e.target)) closeNetworkPanel();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !panel.hidden) {
      closeNetworkPanel();
      chip.focus();
    }
  });

  const whyToggle = document.getElementById('networkWhyToggle');
  whyToggle.addEventListener('click', () => {
    const why = document.getElementById('networkWhy');
    why.hidden = !why.hidden;
    whyToggle.setAttribute('aria-expanded', String(!why.hidden));
  });

  document.getElementById('networkLinkForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const code = document.getElementById('networkLinkInput').value.trim().toUpperCase();
    if (!code) return;
    if (!sendToServer({ type: 'linkRequest', code })) {
      setLinkStatus('Not connected right now. Please try again in a moment.', true);
    }
  });

  setInterval(renderNetworkLinks, 15 * 1000);
});

function updateFileLists(sharedFiles) {
  files = sharedFiles;
  const deviceFilesList = document.getElementById('deviceFiles');
  const otherFilesList = document.getElementById('otherFiles');

  // Update local files (deviceFilesList)
  deviceFilesList.innerHTML = '';
  const localFiles = Array.from(sharedFilesMap.values())
    .filter(f => f.ownerId === myId)
    .map(f => f.file);
  if (localFiles.length === 0 && sharedFiles.length === 0) {
    const li = document.createElement('li');
    li.textContent = 'No files shared yet. Select files above to start.';
    deviceFilesList.appendChild(li);
  } else {
    localFiles.forEach(file => {
      const li = document.createElement('li');
      li.className = 'own-shared-item';
      const span = document.createElement('span');
      span.textContent = file.name;
      const stopBtn = document.createElement('button');
      stopBtn.className = 'stop-share-btn';
      stopBtn.textContent = '×';
      stopBtn.title = 'Stop sharing';
      // Stop propagation so this click doesn't bubble to #deviceDragDropArea's own
      // click handler, which opens the file picker.
      stopBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        stopSharingFile(file.name);
      });
      li.append(span, stopBtn);
      deviceFilesList.appendChild(li);
    });
  }

  // Update other devices' files (otherFilesList)
  const existingFiles = new Map(files.map(f => [f.name + f.ownerId, f]));
  const newFiles = sharedFiles.filter(file => file.ownerId !== myId);
  newFiles.forEach(file => {
    existingFiles.set(file.name + file.ownerId, file);
  });

  otherFilesList.innerHTML = '';
  const otherFiles = Array.from(existingFiles.values()).filter(file => file.ownerId !== myId);
  if (otherFiles.length === 0) {
    const li = document.createElement('li');
    li.textContent = 'No files available yet. Connect another device to see shared files.';
    otherFilesList.appendChild(li);
  } else {
    otherFiles.forEach(file => {
      const li = document.createElement('li');
      const sizeInKB = (file.size / 1024).toFixed(2);
      const span = document.createElement('span');
      span.textContent = `${file.name} (${sizeInKB} KB)`;
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.dataset.fileName = file.name;
      checkbox.dataset.ownerId = file.ownerId;
      li.append(span, checkbox);
      otherFilesList.appendChild(li);
      sharedFilesMap.set(file.name, { ...file, ownerId: file.ownerId });
    });
  }
}

function updateTextLists(sharedTexts) {
  lastSharedTexts = sharedTexts;
  const deviceTextsList = document.getElementById('deviceTexts');
  const otherTextsList = document.getElementById('otherTexts');

  // Update local texts (deviceTextsList) -- rendered from our own map, same pattern
  // as updateFileLists uses sharedFilesMap, so it stays correct even before the
  // server's broadcast round-trips back.
  deviceTextsList.innerHTML = '';
  const localTexts = Array.from(sharedTextsMap.entries())
    .filter(([, t]) => t.ownerId === myId)
    .map(([id, t]) => ({ id, ...t }));
  if (localTexts.length === 0) {
    const li = document.createElement('li');
    li.textContent = 'No text shared yet. Type something above to start.';
    deviceTextsList.appendChild(li);
  } else {
    localTexts.forEach(t => {
      const li = document.createElement('li');
      li.className = 'own-shared-item';
      const span = document.createElement('span');
      span.className = 'text-content';
      span.textContent = t.text;
      const stopBtn = document.createElement('button');
      stopBtn.className = 'stop-share-btn';
      stopBtn.textContent = '×';
      stopBtn.title = 'Stop sharing';
      stopBtn.addEventListener('click', () => stopSharingText(t.id));
      li.append(span, stopBtn);
      deviceTextsList.appendChild(li);
    });
  }

  // Update other devices' texts (otherTextsList) -- shows just the label until the
  // user fetches the full text P2P (see requestText()), then shows it in full.
  otherTextsList.innerHTML = '';
  const otherTexts = sharedTexts.filter(t => t.ownerId !== myId);
  if (otherTexts.length === 0) {
    const li = document.createElement('li');
    li.textContent = 'No text available yet. Connect another device to see shared text.';
    otherTextsList.appendChild(li);
  } else {
    otherTexts.forEach(t => {
      const li = document.createElement('li');
      const span = document.createElement('span');
      span.className = 'text-content';
      const copyBtn = document.createElement('button');
      copyBtn.className = 'btn-share';
      copyBtn.textContent = 'Copy';
      const revealedText = revealedTexts.get(t.id);
      if (revealedText !== undefined) {
        span.textContent = revealedText;
        copyBtn.addEventListener('click', () => copyTextToClipboard(revealedText, copyBtn));
      } else {
        span.textContent = `${t.label} (${t.length} char${t.length === 1 ? '' : 's'})`;
        copyBtn.addEventListener('click', () => requestText(t.ownerId, t.id, copyBtn));
      }
      li.append(span, copyBtn);
      otherTextsList.appendChild(li);
    });
  }
}

function switchTab(tabName) {
  document.querySelectorAll('.tab-button').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.tab === tabName);
  });
  document.querySelectorAll('.tab-panel').forEach(panel => {
    panel.classList.toggle('active', panel.id === `tab-${tabName}`);
  });
}

function shareText() {
  const textInput = document.getElementById('textInput');
  const text = textInput.value;
  if (!text.trim()) return;

  textCounter += 1;
  const id = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  const label = `Message ${textCounter}`;
  const timestamp = Date.now();

  sharedTextsMap.set(id, { text, ownerId: myId, timestamp, label, length: text.length });
  textInput.value = '';

  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'shareText', id, label, length: text.length, timestamp }));
    console.log('Shared text:', id, label);
  } else {
    console.error('WebSocket not open, text will be re-shared on reconnect');
  }
  updateTextLists(lastSharedTexts);
}

function stopSharingText(id) {
  sharedTextsMap.delete(id);
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'stopSharingText', id }));
  }
  updateTextLists(lastSharedTexts.filter(t => t.id !== id));
}

function stopSharing() {
  isSharing = false;
  sharedFilesMap.clear();
  document.getElementById('deviceFiles').innerHTML = '';
  console.log('Stopped sharing, notifying peers');

  // Cancel every in-flight send, on every incoming connection, and notify each peer.
  for (const [, conn] of incomingConnections) {
    if (!conn.sendFileIds || conn.sendFileIds.size === 0) continue;
    conn.sendFileIds.forEach(fileId => {
      const transfer = transfers.get(fileId);
      if (conn.dc?.readyState === 'open') {
        conn.dc.send(JSON.stringify({ type: 'stop', fileId, fileName: transfer?.fileName }));
      }
      cleanupTransfer(fileId);
    });
    conn.sendFileIds.clear();
  }

  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'stopSharing' }));
  }
}

function stopSharingFile(name) {
  sharedFilesMap.delete(name);
  console.log('Stopped sharing file:', name);

  // Cancel any in-flight send of this specific file only, same as stopSharing() does
  // for all files, but scoped to just the one being stopped.
  for (const [, conn] of incomingConnections) {
    if (!conn.sendFileIds || conn.sendFileIds.size === 0) continue;
    conn.sendFileIds.forEach(fileId => {
      const transfer = transfers.get(fileId);
      if (transfer?.fileName !== name) return;
      if (conn.dc?.readyState === 'open') {
        conn.dc.send(JSON.stringify({ type: 'stop', fileId, fileName: name }));
      }
      cleanupTransfer(fileId);
      conn.sendFileIds.delete(fileId);
    });
  }

  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'stopSharingFile', name }));
  }
  updateFileLists(files);
}

function shareFilesToNetwork() {
  const fileMetadata = Array.from(sharedFilesMap.values())
    .filter(f => f.ownerId === myId)
    .map(f => ({
      name: f.file.name,
      size: f.file.size,
      timestamp: Date.now(),
      ownerId: myId
    }));
  if (fileMetadata.length > 0 && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'share', files: fileMetadata }));
    console.log('Shared files:', fileMetadata);
  } else {
    console.error('No files to share or WebSocket not open');
  }
}

function requestFile(job) {
  const { ownerId, fileName, fileId } = job;
  console.log('requestFile called - ownerId:', ownerId, 'fileId:', fileId, 'attempt:', job.attempts);

  // Drop any leftover connection to this peer. Only one download runs at a time and
  // every finished one detaches itself, so a leftover never owns a live download;
  // detaching (rather than tearing down) keeps it from re-entering the queue.
  const stale = outgoingConnections.get(ownerId);
  if (stale) detachOutgoing(ownerId, stale);

  updateProgress(fileId, 0, `Creating WebRTC offer for ${fileName}...`, 'setup');

  let pc;
  try {
    pc = new RTCPeerConnection({
      iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
      ]
    });
    console.log('RTCPeerConnection created');
  } catch (error) {
    console.error('Error creating RTCPeerConnection:', error);
    failTransfer(fileId, `Failed to initialize WebRTC for ${fileName}`);
    isDownloading = false;
    processDownloadQueue();
    return;
  }

  // connId tags every signal for this negotiation, so a late answer or ICE
  // candidate from an earlier attempt can't be applied to this one.
  const conn = {
    pc,
    dc: null,
    pendingCandidates: [],
    fileId,
    job,
    connId: newConnId(),
    lastActivity: Date.now(),
    receiving: false,
  };
  outgoingConnections.set(ownerId, conn);

  // Abandons the attempt (and retries it) when it stops making progress, instead of
  // waiting forever for a peer that will never answer.
  conn.watchdog = setInterval(() => {
    const limit = conn.receiving ? DOWNLOAD_STALL_TIMEOUT : DOWNLOAD_SETUP_TIMEOUT;
    if (Date.now() - conn.lastActivity > limit) {
      console.warn('Download stalled, giving up on this attempt:', fileId);
      teardownOutgoing(ownerId, conn);
    }
  }, 2000);

  const dc = pc.createDataChannel('fileTransfer', { binaryType: 'arraybuffer' });
  conn.dc = dc;
  console.log('DataChannel created with binaryType: arraybuffer');

  dc.onopen = () => {
    console.log('DataChannel opened');
    conn.lastActivity = Date.now();
    if (dc.readyState === 'open') {
      updateProgress(fileId, 0, `Requesting ${fileName} from peer...`, 'setup');
      dc.send(JSON.stringify({ type: 'request', fileName, fileId }));
    }
  };
  dc.onmessage = (e) => handleDataChannelMessage(e, conn, ownerId);
  dc.onerror = (error) => {
    console.error('DataChannel error:', error);
  };
  dc.onclose = () => {
    console.log('DataChannel closed');
    teardownOutgoing(ownerId, conn);
  };

  pc.onicecandidate = (e) => {
    if (e.candidate) {
      sendToServer({
        type: 'signal',
        targetId: ownerId,
        connId: conn.connId,
        signal: { candidate: e.candidate },
      });
      updateProgress(fileId, 0, `Connecting to the other device for ${fileName}...`, 'setup');
    }
  };
  pc.onconnectionstatechange = () => {
    console.log('Connection state:', pc.connectionState);
    if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
      teardownOutgoing(ownerId, conn);
    }
  };
  pc.oniceconnectionstatechange = () => {
    console.log('ICE connection state:', pc.iceConnectionState);
  };
  pc.onicecandidateerror = (e) => {
    console.error('ICE candidate error:', e.errorText, 'URL:', e.url);
  };

  console.log('Creating offer');
  pc.createOffer()
    .then(offer => pc.setLocalDescription(offer))
    .then(() => {
      console.log('Local description set, sending offer to target:', ownerId);
      updateProgress(fileId, 0, `Waiting for the other device to answer for ${fileName}...`, 'setup');
      // If the server connection is down this is lost; the watchdog then retries
      // once it's had time to reconnect, instead of burning every attempt at once.
      sendToServer({
        type: 'signal',
        targetId: ownerId,
        connId: conn.connId,
        signal: pc.localDescription,
      });
    })
    .catch(error => {
      console.error('WebRTC setup error:', error);
      teardownOutgoing(ownerId, conn);
    });
}

function newConnId() {
  return crypto.randomUUID
    ? crypto.randomUUID()
    : Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
}

// Fetches one shared text item's full content P2P from its owner, kept deliberately
// separate from requestFile()'s chunked transfer protocol/connections above -- text
// is small and single-shot, and this way a Copy click can never interfere with an
// in-flight file transfer to/from the same peer.
function requestText(ownerId, textId, button) {
  console.log('requestText called - ownerId:', ownerId, 'textId:', textId);

  const stale = outgoingTextConnections.get(ownerId);
  if (stale) teardownOutgoingText(ownerId, stale);

  let pc;
  try {
    pc = new RTCPeerConnection({
      iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
      ]
    });
  } catch (error) {
    console.error('Error creating RTCPeerConnection for text:', error);
    flashButton(button, 'Error');
    return;
  }

  const conn = { pc, dc: null, pendingCandidates: [], textId };
  outgoingTextConnections.set(ownerId, conn);

  const dc = pc.createDataChannel('textTransfer');
  conn.dc = dc;

  if (button) {
    button.disabled = true;
    button.textContent = 'Copying...';
  }

  dc.onopen = () => {
    if (dc.readyState === 'open') {
      dc.send(JSON.stringify({ type: 'requestText', textId }));
    }
  };
  dc.onmessage = (e) => handleTextDataChannelMessage(e, conn, ownerId, button);
  dc.onerror = (error) => {
    console.error('Text data channel error:', error);
    flashButton(button, 'Error');
  };
  dc.onclose = () => teardownOutgoingText(ownerId, conn);

  pc.onicecandidate = (e) => {
    if (e.candidate) {
      ws.send(JSON.stringify({
        type: 'signal',
        targetId: ownerId,
        kind: 'text',
        signal: { candidate: e.candidate },
      }));
    }
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed' || pc.connectionState === 'closed') {
      teardownOutgoingText(ownerId, conn);
    }
  };

  pc.createOffer()
    .then(offer => pc.setLocalDescription(offer))
    .then(() => {
      ws.send(JSON.stringify({
        type: 'signal',
        targetId: ownerId,
        kind: 'text',
        signal: pc.localDescription,
      }));
    })
    .catch(error => {
      console.error('WebRTC setup error for text:', error);
      flashButton(button, 'Error');
      teardownOutgoingText(ownerId, conn);
    });
}

function handleTextDataChannelMessage(e, conn, peerId, button) {
  const message = JSON.parse(e.data);
  if (message.type === 'requestText') {
    const entry = sharedTextsMap.get(message.textId);
    if (entry && entry.ownerId === myId) {
      conn.dc.send(JSON.stringify({ type: 'textData', textId: message.textId, text: entry.text }));
    } else {
      conn.dc.send(JSON.stringify({ type: 'textUnavailable', textId: message.textId }));
    }
  } else if (message.type === 'textData') {
    revealedTexts.set(message.textId, message.text);
    copyTextToClipboard(message.text, button);
    // Re-render once the copy confirmation has had time to show, swapping the item
    // over to its full-text (revealed) presentation.
    setTimeout(() => updateTextLists(lastSharedTexts), 1500);
    teardownOutgoingText(peerId, conn);
  } else if (message.type === 'textUnavailable') {
    flashButton(button, 'Unavailable');
    teardownOutgoingText(peerId, conn);
  }
}

async function copyTextToClipboard(text, button) {
  try {
    await navigator.clipboard.writeText(text);
    flashButton(button, 'Copied!');
  } catch (error) {
    console.error('Clipboard write failed:', error);
    flashButton(button, 'Copy failed');
  }
}

function flashButton(button, message) {
  if (!button) return;
  const original = 'Copy';
  button.textContent = message;
  setTimeout(() => {
    button.textContent = original;
    button.disabled = false;
  }, 1500);
}

function handleTextSignal(data) {
  console.log('Received text signal from:', data.fromId);
  const peerId = data.fromId;

  if (data.signal.type === 'offer') {
    const stalePrev = incomingTextConnections.get(peerId);
    if (stalePrev) teardownIncomingText(peerId, stalePrev);

    let pc;
    try {
      pc = new RTCPeerConnection({
        iceServers: [
          { urls: 'stun:stun.l.google.com:19302' },
          { urls: `turn:${hostname}:3478`, username: 'localshare', credential: 'fbc7d1ec0a39eb804d78c8f7cf53bf7fa5d92dc0' }
        ]
      });
    } catch (error) {
      console.error('Error creating RTCPeerConnection for incoming text offer:', error);
      return;
    }

    const conn = { pc, dc: null, pendingCandidates: [] };
    incomingTextConnections.set(peerId, conn);

    pc.ondatachannel = (e) => {
      conn.dc = e.channel;
      conn.dc.onmessage = (e2) => handleTextDataChannelMessage(e2, conn, peerId);
      conn.dc.onerror = (error) => console.error('Incoming text data channel error:', error);
      conn.dc.onclose = () => teardownIncomingText(peerId, conn);
    };
    pc.onicecandidate = (e) => {
      if (e.candidate) {
        ws.send(JSON.stringify({
          type: 'signal',
          targetId: peerId,
          kind: 'text',
          signal: { candidate: e.candidate },
        }));
      }
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        teardownIncomingText(peerId, conn);
      }
    };

    pc.setRemoteDescription(new RTCSessionDescription(data.signal))
      .then(() => {
        conn.pendingCandidates.forEach(candidate => pc.addIceCandidate(new RTCIceCandidate(candidate)));
        conn.pendingCandidates = [];
        return pc.createAnswer();
      })
      .then(answer => pc.setLocalDescription(answer))
      .then(() => {
        ws.send(JSON.stringify({
          type: 'signal',
          targetId: peerId,
          kind: 'text',
          signal: pc.localDescription,
        }));
      })
      .catch(error => {
        console.error('Error handling text offer:', error);
        teardownIncomingText(peerId, conn);
      });

  } else if (data.signal.type === 'answer') {
    const conn = outgoingTextConnections.get(peerId);
    if (!conn) return;
    conn.pc.setRemoteDescription(new RTCSessionDescription(data.signal))
      .then(() => {
        conn.pendingCandidates.forEach(candidate => conn.pc.addIceCandidate(new RTCIceCandidate(candidate)));
        conn.pendingCandidates = [];
      })
      .catch(error => console.error('Error handling text answer:', error));

  } else if (data.signal.candidate) {
    const conn = outgoingTextConnections.get(peerId) || incomingTextConnections.get(peerId);
    if (!conn) return;
    if (conn.pc.remoteDescription) {
      conn.pc.addIceCandidate(new RTCIceCandidate(data.signal.candidate))
        .catch(error => console.error('Error adding text ICE candidate:', error));
    } else {
      conn.pendingCandidates.push(data.signal.candidate);
    }
  }
}

function handleSignal(data) {
  console.log('Received signal from:', data.fromId);
  const peerId = data.fromId;

  if (data.signal.type === 'offer') {
    // Replace any stale/previous incoming connection from this specific peer only.
    const stalePrev = incomingConnections.get(peerId);
    if (stalePrev) teardownIncoming(peerId, stalePrev);

    let pc;
    try {
      pc = new RTCPeerConnection({
        iceServers: [
          { urls: 'stun:stun.l.google.com:19302' },
          { urls: `turn:${hostname}:3478`, username: 'localshare', credential: 'fbc7d1ec0a39eb804d78c8f7cf53bf7fa5d92dc0' }
        ]
      });
    } catch (error) {
      console.error('Error creating RTCPeerConnection for incoming offer:', error);
      return;
    }

    // Echo the requester's connId (absent from older clients) on every signal back.
    const connId = typeof data.connId === 'string' ? data.connId : undefined;
    const conn = { pc, dc: null, pendingCandidates: [], sendFileIds: new Set(), connId };
    incomingConnections.set(peerId, conn);

    pc.ondatachannel = (e) => {
      conn.dc = e.channel;
      conn.dc.binaryType = 'arraybuffer';
      conn.dc.onopen = () => {
        console.log('Incoming DataChannel opened');
      };
      conn.dc.onmessage = (e2) => handleDataChannelMessage(e2, conn, peerId);
      conn.dc.onerror = (error) => console.error('Incoming DataChannel error:', error);
      conn.dc.onclose = () => {
        console.log('Incoming DataChannel closed');
        teardownIncoming(peerId, conn);
      };
    };
    pc.onicecandidate = (e) => {
      if (e.candidate) {
        sendToServer({
          type: 'signal',
          targetId: peerId,
          connId,
          signal: { candidate: e.candidate },
        });
      }
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        teardownIncoming(peerId, conn);
      }
    };

    pc.setRemoteDescription(new RTCSessionDescription(data.signal))
      .then(() => {
        conn.pendingCandidates.forEach(candidate => pc.addIceCandidate(new RTCIceCandidate(candidate)));
        conn.pendingCandidates = [];
        return pc.createAnswer();
      })
      .then(answer => pc.setLocalDescription(answer))
      .then(() => {
        sendToServer({
          type: 'signal',
          targetId: peerId,
          connId,
          signal: pc.localDescription,
        });
      })
      .catch(error => {
        console.error('Error handling offer:', error);
        teardownIncoming(peerId, conn);
      });

  } else if (data.signal.type === 'answer') {
    const conn = outgoingConnections.get(peerId);
    // An answer to an attempt we've since abandoned must not be applied to its replacement.
    if (!conn || (data.connId && data.connId !== conn.connId)) return;
    if (conn.pc.signalingState !== 'have-local-offer') return;
    conn.pc.setRemoteDescription(new RTCSessionDescription(data.signal))
      .then(() => {
        conn.pendingCandidates.forEach(candidate => conn.pc.addIceCandidate(new RTCIceCandidate(candidate)));
        conn.pendingCandidates = [];
      })
      .catch(error => console.error('Error handling answer:', error));

  } else if (data.signal.candidate) {
    // A candidate could belong to either an outgoing or incoming negotiation with this
    // peer. The connId picks the right one, and drops candidates for an attempt that's
    // already gone. Older clients send no connId; their candidates go to the connection
    // negotiated without one (an incoming connection they requested), else whichever exists.
    const out = outgoingConnections.get(peerId);
    const inc = incomingConnections.get(peerId);
    const conn = data.connId
      ? [out, inc].find(c => c && c.connId === data.connId)
      : [out, inc].find(c => c && !c.connId) || out || inc;
    if (!conn) return;
    if (conn.pc.remoteDescription) {
      conn.pc.addIceCandidate(new RTCIceCandidate(data.signal.candidate))
        .catch(error => console.error('Error adding ICE candidate:', error));
    } else {
      conn.pendingCandidates.push(data.signal.candidate);
    }
  }
}

function handleDataChannelMessage(e, conn, peerId) {
  if (typeof e.data === 'string') {
    const message = JSON.parse(e.data);
    console.log('Received message:', message);
    if (message.type === 'request') {
      const file = sharedFilesMap.get(message.fileName)?.file;
      if (file && isSharing) {
        sendFileWithProgress(file, message.fileId, conn);
      } else if (conn.dc?.readyState === 'open') {
        // Say so, rather than leaving the requester waiting for bytes that never come.
        conn.dc.send(JSON.stringify({ type: 'stop', fileId: message.fileId, fileName: message.fileName }));
      }
    } else if (message.type === 'fileSize') {
      if (message.fileId !== conn.fileId) return;
      conn.receiving = true;
      conn.lastActivity = Date.now();
      const fileId = message.fileId;
      let existing = transfers.get(fileId);
      if (!existing) {
        existing = {
          fileName: message.fileName,
          totalSize: 0,
          receivedSize: 0,
          pendingChunks: [],
          pendingBytes: 0,
          blobParts: [],
          progressBarId: createProgressBar(fileId, message.fileName, 'receive'),
          direction: 'receive'
        };
        transfers.set(fileId, existing);
      }
      existing.totalSize = message.size || 0;
      existing.fileName = message.fileName;
      console.log(`Set totalSize for ${fileId} to ${message.size} bytes`);
      updateProgress(fileId, 0, `Receiving ${message.fileName} (0.00 KB of ${(message.size / 1024).toFixed(2)} KB)...`, 'receive');
    } else if (message.type === 'end') {
      if (message.fileId !== conn.fileId) return;
      console.log('Received end message, finalizing download');
      // Detach this connection before finalizing: finalizing starts the next queued
      // download, which must find neither this connection nor its download still
      // registered (that used to start two downloads at once, one of which hung).
      conn.fileId = null;
      conn.job = null;
      detachOutgoing(peerId, conn);
      receiveFileWithProgress(message.fileId);
    } else if (message.type === 'stop') {
      if (message.fileId !== conn.fileId) return;
      console.log('Transfer stopped by sender:', message.fileId);
      conn.fileId = null;
      conn.job = null;
      detachOutgoing(peerId, conn);
      failTransfer(message.fileId, `${message.fileName || 'The file'} is no longer shared.`);
      isDownloading = false;
      processDownloadQueue();
    }
  } else {
    // Routed via this specific connection's current fileId -- not a global search over
    // every in-flight transfer -- so a stale/orphaned entry from an earlier failed
    // transfer can never intercept bytes meant for the current one.
    const fileId = conn.fileId;
    const transfer = fileId ? transfers.get(fileId) : undefined;
    if (transfer) {
      conn.lastActivity = Date.now();
      let byteLength = 0;
      if (e.data instanceof ArrayBuffer && e.data.byteLength > 0) {
        byteLength = e.data.byteLength;
      } else if (e.data instanceof Blob && e.data.size > 0) {
        byteLength = e.data.size;
      } else {
        console.warn(`Received invalid chunk for ${fileId}, type: ${e.data?.constructor?.name || 'unknown'}`);
        return;
      }
      transfer.pendingChunks.push(e.data);
      transfer.pendingBytes += byteLength;
      transfer.receivedSize += byteLength;

      // Periodically coalesce raw chunks into a Blob so peak memory stays bounded
      // instead of holding the whole file as an ever-growing array of ArrayBuffers --
      // the thing that OOMs a tab on a memory-constrained device for large files.
      const COALESCE_THRESHOLD = 4 * 1024 * 1024; // 4 MB
      if (transfer.pendingBytes >= COALESCE_THRESHOLD) {
        transfer.blobParts.push(new Blob(transfer.pendingChunks));
        transfer.pendingChunks = [];
        transfer.pendingBytes = 0;
      }

      console.log(`Received chunk for ${fileId}, byteLength: ${byteLength}, receivedSize: ${transfer.receivedSize}, totalSize: ${transfer.totalSize}`);
      const progress = transfer.totalSize > 0 ? (transfer.receivedSize / transfer.totalSize) * 100 : 0;
      updateProgress(fileId, progress, `Receiving ${transfer.fileName} (${(transfer.receivedSize / 1024).toFixed(2)} KB of ${(transfer.totalSize / 1024).toFixed(2)} KB)...`, 'receive');
    } else {
      console.warn(`No active transfer for chunk from peer ${peerId} (fileId: ${fileId})`);
    }
  }
}

async function sendFileWithProgress(file, fileId, conn) {
  if (!isSharing || conn.dc?.readyState !== 'open') {
    console.warn('Cannot send file: not sharing or data channel closed');
    return;
  }

  const CHUNK_SIZE = 65536;       // 64 KB per chunk
  const HIGH_WATERMARK = 1048576; // pause sending when buffer exceeds 1 MB
  const LOW_WATERMARK = 262144;   // resume when buffer drains to 256 KB

  const totalSize = file.size;
  let offset = 0;
  let paused = false;

  conn.sendFileIds.add(fileId);
  transfers.set(fileId, {
    fileName: file.name,
    totalSize,
    sentSize: 0,
    progressBarId: createProgressBar(fileId, file.name, 'send'),
    direction: 'send'
  });

  conn.dc.send(JSON.stringify({ type: 'fileSize', size: totalSize, fileName: file.name, fileId }));
  console.log(`Sent fileSize for ${fileId}: ${totalSize} bytes`);
  conn.dc.bufferedAmountLowThreshold = LOW_WATERMARK;
  updateProgress(fileId, 0, `Sending ${file.name} (0.00 KB of ${(totalSize / 1024).toFixed(2)} KB)...`, 'send');

  async function pump() {
    while (offset < totalSize) {
      if (!isSharing || conn.dc.readyState !== 'open') {
        conn.sendFileIds.delete(fileId);
        cleanupTransfer(fileId);
        return;
      }

      if (conn.dc.bufferedAmount >= HIGH_WATERMARK) {
        paused = true;
        return; // onbufferedamountlow will restart pump()
      }

      const end = Math.min(offset + CHUNK_SIZE, totalSize);
      let chunk;
      try {
        chunk = await file.slice(offset, end).arrayBuffer();
        conn.dc.send(chunk);
      } catch (err) {
        console.error(`Send error for ${fileId}:`, err);
        conn.sendFileIds.delete(fileId);
        cleanupTransfer(fileId);
        return;
      }

      offset = end;
      const transfer = transfers.get(fileId);
      if (transfer) {
        transfer.sentSize = offset;
        const progress = (offset / totalSize) * 100;
        updateProgress(fileId, progress, `Sending ${file.name} (${(offset / 1024).toFixed(2)} KB of ${(totalSize / 1024).toFixed(2)} KB)...`, 'send');
      }
    }

    conn.dc.onbufferedamountlow = null;
    conn.dc.send(JSON.stringify({ type: 'end', fileId }));
    updateProgress(fileId, 100, `Sent ${file.name}`, 'send');
    conn.sendFileIds.delete(fileId);
    if (conn.sendFileIds.size === 0) showSupportPrompt();
  }

  conn.dc.onbufferedamountlow = () => {
    if (paused) {
      paused = false;
      pump();
    }
  };

  pump();
}

function receiveFileWithProgress(fileId) {
  const transfer = transfers.get(fileId);
  if (!transfer || transfer.receivedSize === 0) {
    console.warn(`No valid chunks for ${fileId}, skipping download`);
    cleanupTransfer(fileId);
    isDownloading = false;
    processDownloadQueue();
    return;
  }

  if (transfer.pendingChunks.length > 0) {
    transfer.blobParts.push(new Blob(transfer.pendingChunks));
    transfer.pendingChunks = [];
    transfer.pendingBytes = 0;
  }

  const receivedSize = transfer.receivedSize;
  const progress = transfer.totalSize > 0 ? (receivedSize / transfer.totalSize) * 100 : 100;
  console.log(`Finalizing download for ${fileId}: receivedSize: ${receivedSize}, totalSize: ${transfer.totalSize}, progress: ${progress}%`);
  updateProgress(fileId, progress, `Finalizing ${transfer.fileName}...`, 'receive');

  const blob = new Blob(transfer.blobParts);
  transfer.blobParts = []; // release references so they can be GC'd once the download starts
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = transfer.fileName || 'downloaded_file';
  a.click();
  URL.revokeObjectURL(url);

  updateProgress(fileId, 100, `Received ${transfer.fileName}`, 'receive');
  isDownloading = false;
  processDownloadQueue();
  if (!isDownloading) showSupportPrompt();
}

// Shown once a batch of downloads has finished, or on the sending device once
// it has nothing left to send to a peer, and then not again for 30 days
// after it is dismissed. localStorage can be unavailable (private windows,
// blocked site data); the prompt then simply shows after each batch.
const SUPPORT_PROMPT_KEY = 'supportPromptDismissedAt';
const SUPPORT_PROMPT_QUIET_MS = 30 * 24 * 60 * 60 * 1000;

function showSupportPrompt() {
  const prompt = document.getElementById('supportPrompt');
  if (!prompt) return;
  try {
    const dismissedAt = Number(localStorage.getItem(SUPPORT_PROMPT_KEY)) || 0;
    if (Date.now() - dismissedAt < SUPPORT_PROMPT_QUIET_MS) return;
  } catch (e) {}
  prompt.hidden = false;
}

document.getElementById('supportPromptDismiss')?.addEventListener('click', () => {
  document.getElementById('supportPrompt').hidden = true;
  try {
    localStorage.setItem(SUPPORT_PROMPT_KEY, String(Date.now()));
  } catch (e) {}
});

window.onload = registerDevice;
