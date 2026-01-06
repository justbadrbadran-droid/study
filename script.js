// --- Config & State ---
const PREDEFINED_QUALITY = {
    '144': { width: 256, height: 144, frameRate: 15 },
    '240': { width: 426, height: 240, frameRate: 15 },
    '360': { width: 640, height: 360, frameRate: 24 },
    '480': { width: 854, height: 480, frameRate: 30 },
    '720': { width: 1280, height: 720, frameRate: 30 }
};

const STATE = {
    myPeerId: null,
    roomId: null,
    isHost: false,
    currentStream: null, // The stream being sent (Raw or Canvas)
    rawStream: null, // The original camera stream
    canvasStream: null, // The filtered stream
    peers: {},
    quality: '480',
    currentCamId: null,
    micEnabled: true,
    camEnabled: true,
    filterActive: false,
    faceModel: null
};

// --- DOM Elements ---
const videoGrid = document.getElementById('videoGrid');
const roomIdDisplay = document.getElementById('roomIdDisplay');
const toggleCamBtn = document.getElementById('toggleCamBtn');
const toggleMicBtn = document.getElementById('toggleMicBtn');
const bellBtn = document.getElementById('bellBtn');
const filterBtn = document.getElementById('filterBtn');
const leaveBtn = document.getElementById('leaveBtn');
const settingsBtn = document.getElementById('settingsBtn');
const settingsModal = document.getElementById('settingsModal');
const closeSettingsBtn = document.getElementById('closeSettingsBtn');
const cameraSelect = document.getElementById('cameraSelect');
const qualityBtns = document.querySelectorAll('.quality-btn');
const toast = document.getElementById('toast');
const bellSound = document.getElementById('bellSound');

// Filter Elements
const localVideo = document.getElementById('localVideo');
const filterCanvas = document.getElementById('filterCanvas');
const ctx = filterCanvas.getContext('2d');

// --- Initialization ---

function getRoomIdFromHash() {
    const hash = window.location.hash.substring(1);
    if (hash) return hash;
    const newId = Math.random().toString(36).substring(2, 36);
    window.location.hash = newId;
    return newId;
}

async function init() {
    STATE.roomId = getRoomIdFromHash();
    roomIdDisplay.textContent = `غرفة: ${STATE.roomId}`;

    setupUI();
    await startStream();

    // Load ML5 Model implicitly? Or wait for user to click filter
    // We will load it when needed or in background

    initPeer();
}

// --- Stream Management ---

async function startStream() {
    const constraints = {
        video: {
            ...PREDEFINED_QUALITY[STATE.quality],
            deviceId: STATE.currentCamId ? { exact: STATE.currentCamId } : undefined
        },
        audio: true
    };

    try {
        if (STATE.rawStream) {
            STATE.rawStream.getTracks().forEach(t => t.stop());
        }

        // 1. Get User Media
        const stream = await navigator.mediaDevices.getUserMedia(constraints);
        STATE.rawStream = stream;

        // Apply initial Mute/Cam state
        // Improved: Don't trust defaults, force them
        setTrackState(stream, 'audio', STATE.micEnabled);
        setTrackState(stream, 'video', STATE.camEnabled);

        // 2. Setup Local Video Element (Source for Canvas or Display)
        localVideo.srcObject = stream;
        localVideo.onloadedmetadata = () => {
            localVideo.play();
            // Resize canvas to match video
            filterCanvas.width = localVideo.videoWidth;
            filterCanvas.height = localVideo.videoHeight;
        };

        // 3. Determine which stream to send
        // If filter is active, we keep using the canvas stream but update source
        if (STATE.filterActive) {
            // Re-init filter loop if needed? 
            // The canvas loop uses 'localVideo', which is now updated.
            // We just need to make sure audio track is fresh in the canvas stream?
            updateCanvasAudioTrack();
        } else {
            STATE.currentStream = stream;
        }

        // 4. Update Peers
        replaceTracksForPeers(STATE.currentStream);

    } catch (err) {
        console.error("Error accessing media:", err);
        alert("خطأ: تأكد من السماح للمايكروفون والكاميرا.");
    }
}

function setTrackState(stream, kind, enabled) {
    if (!stream) return;
    const track = kind === 'video' ? stream.getVideoTracks()[0] : stream.getAudioTracks()[0];
    if (track) track.enabled = enabled;
}

function replaceTracksForPeers(newStream) {
    if (!newStream) return;

    // Careful: audio track might be missing if canvas stream
    const videoTrack = newStream.getVideoTracks()[0];
    const audioTrack = newStream.getAudioTracks()[0];

    Object.values(STATE.peers).forEach(peerObj => {
        if (peerObj.call && peerObj.call.peerConnection) {
            const senders = peerObj.call.peerConnection.getSenders();
            const videoSender = senders.find(s => s.track && s.track.kind === 'video');
            const audioSender = senders.find(s => s.track && s.track.kind === 'audio');

            if (videoSender && videoTrack) videoSender.replaceTrack(videoTrack).catch(e => console.log('Replace Video Error', e));

            // Audio is tricky. Canvas streams often don't have audio.
            // We should ALWAYS take audio from STATE.rawStream
            if (audioSender && STATE.rawStream) {
                const rawAudio = STATE.rawStream.getAudioTracks()[0];
                if (rawAudio) audioSender.replaceTrack(rawAudio).catch(e => console.log('Replace Audio Error', e));
            }
        }
    });

    STATE.currentStream = newStream;
}

// --- Face Filter Logic ---

async function toggleFilter() {
    STATE.filterActive = !STATE.filterActive;
    const btn = document.getElementById('filterBtn');

    if (STATE.filterActive) {
        btn.classList.add('active'); // Style for active
        btn.style.backgroundColor = 'var(--primary)';

        // Show Canvas, possibly hide video (or keep it for debug/source)
        filterCanvas.style.display = 'block';
        localVideo.style.display = 'none'; // Hide raw video

        // Initialize ML5 if not ready
        if (!STATE.faceModel) {
            toast.textContent = "جاري تحميل الفلتر...";
            showToast();
            STATE.faceModel = await ml5.faceApi(localVideo, {
                withLandmarks: true,
                withDescriptors: false,
                minConfidence: 0.5
            });
            detectFace();
        }

        // Start Canvas Loop
        drawFilterLoop();

        // Create Canvas Stream
        const canvasStream = filterCanvas.captureStream(30);
        // Add Audio from Raw Stream
        if (STATE.rawStream) {
            const audioTrack = STATE.rawStream.getAudioTracks()[0];
            if (audioTrack) canvasStream.addTrack(audioTrack);
        }
        STATE.canvasStream = canvasStream;

        // Switch to Canvas Stream
        replaceTracksForPeers(STATE.canvasStream);

    } else {
        btn.classList.remove('active');
        btn.style.backgroundColor = '';

        // Hide Canvas, Show Video
        filterCanvas.style.display = 'none';
        localVideo.style.display = 'block';

        // Switch to Raw Stream
        replaceTracksForPeers(STATE.rawStream);
    }
}

function detectFace() {
    if (!STATE.faceModel || !STATE.filterActive) return;
    STATE.faceModel.detect((err, results) => {
        if (results) STATE.faces = results; // Store results
        detectFace(); // Recursive
    });
}

function drawFilterLoop() {
    if (!STATE.filterActive) return;

    ctx.clearRect(0, 0, filterCanvas.width, filterCanvas.height);

    // Draw Video Background
    ctx.save();
    ctx.scale(-1, 1); // Mirror
    ctx.drawImage(localVideo, -filterCanvas.width, 0, filterCanvas.width, filterCanvas.height);
    ctx.restore();

    // Draw Effects
    if (STATE.faces && STATE.faces.length > 0) {
        STATE.faces.forEach(face => {
            const leftEye = face.parts.leftEye;
            const rightEye = face.parts.rightEye;
            // Simplified glasses position
            const lx = leftEye[0]._x;
            const ly = leftEye[0]._y;
            const rx = rightEye[3]._x;
            const ry = rightEye[3]._y;

            const centerX = (lx + rx) / 2;
            const centerY = (ly + ry) / 2;
            const width = Math.abs(rx - lx) * 2.5;

            // Draw Glasses (Emoji)
            ctx.save();
            ctx.translate(filterCanvas.width - centerX, centerY); // Adjust for mirror if needed, landmarks are usually unmirrored relative to video? 
            // Warning: Landmarks from ML5 usually match the video element coordinate space. 
            // Since we mirrored the video draw, we need to match that.
            // Actually, let's keep it simple: ML5 coordinates match the source video.
            // If we mirror the DRAWING of the video, we must flip the X of the landmarks too to match the visual.
            // Or simpler: Don't mirror the video draw via context, mirror the CANVAS via CSS?
            // Existing CSS for #filterCanvas has transform: scaleX(-1);
            // So we can draw "normal" on canvas, and CSS flips it all.
            // So we draw simple:

            // Reset context to draw "normal"
            // Wait, previous `ctx.scale(-1, 1)` flipped the video. 
            // If I draw landmarks "normally", they will map to the "unflipped" video.
            // SO:
            // 1. Draw Video Normal.
            // 2. Draw Props Normal.
            // 3. CSS flips the whole canvas.

            // Correct logic:
            // ctx.drawImage(localVideo, 0, 0...); NO flip in JS.

            // Redo draw logic below:
        });
    }

    requestAnimationFrame(drawFilterLoop);
}

// Fixed Draw Loop
function drawFilterLoop() {
    if (!STATE.filterActive) return;

    // Draw Video (Normal)
    ctx.drawImage(localVideo, 0, 0, filterCanvas.width, filterCanvas.height);

    // Draw Effects
    if (STATE.faces && STATE.faces.length > 0) {
        STATE.faces.forEach(face => {
            const leftEye = face.parts.leftEye;
            const rightEye = face.parts.rightEye;
            // Get simplified coordinates logic
            const lx = leftEye[0]._x;
            const rx = rightEye[3]._x;
            const ly = leftEye[0]._y;
            const ry = rightEye[3]._y;

            const centerX = (lx + rx) / 2;
            const centerY = (ly + ry) / 2;

            const eyeDist = Math.sqrt(Math.pow(lx - rx, 2) + Math.pow(ly - ry, 2));
            const glassesSize = eyeDist * 2.2;

            // Draw Glasses
            ctx.font = `${glassesSize}px serif`;
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            ctx.fillText("👓", centerX, centerY);

            // Draw Clouds above head
            // Approximate forehead/top
            const nose = face.parts.noseBridge[0]; // Top of nose
            const cloudY = nose._y - (glassesSize * 1.5);

            ctx.fillText("☁️", centerX - (glassesSize), cloudY);
            ctx.fillText("☁️", centerX + (glassesSize), cloudY);
        });
    }

    requestAnimationFrame(drawFilterLoop);
}


// --- PeerJS Logic (Unchanged but using STATE.currentStream) ---
// ... (Keeping previous logic, ensuring we use generic initPeer) ...

function initPeer() {
    const peer = new Peer(STATE.roomId, { debug: 1 });
    // ... logic to handle id taken ...
    peer.on('open', id => { STATE.isHost = true; STATE.myPeerId = id; });
    peer.on('error', err => {
        if (err.type === 'unavailable-id') {
            initGuest();
        } else { console.error(err); }
    });
    setupPeerEvents(peer);
}

function initGuest() {
    const peer = new Peer(null, { debug: 1 });
    peer.on('open', id => {
        STATE.myPeerId = id;
        connectToPeer(STATE.roomId, peer);
    });
    setupPeerEvents(peer);
}

function setupPeerEvents(peer) {
    STATE.peerInstance = peer;
    peer.on('call', call => {
        // Answer with current stream (Raw or Canvas)
        call.answer(STATE.currentStream);
        handleCall(call);
    });
    peer.on('connection', handleDataConnection);
}

function connectToPeer(peerId, peerInstance = STATE.peerInstance) {
    if (STATE.peers[peerId]) return;
    const conn = peerInstance.connect(peerId);
    handleDataConnection(conn);
    // Call with current stream
    const call = peerInstance.call(peerId, STATE.currentStream);
    handleCall(call);
}

function handleCall(call) {
    const peerId = call.peer;
    if (!STATE.peers[peerId]) STATE.peers[peerId] = {};
    STATE.peers[peerId].call = call;

    call.on('stream', remoteStream => {
        addRemoteVideo(peerId, remoteStream);
    });
    call.on('close', () => removePeer(peerId));
    call.on('error', () => removePeer(peerId));
}

function handleDataConnection(conn) {
    const peerId = conn.peer;
    if (!STATE.peers[peerId]) STATE.peers[peerId] = {};
    STATE.peers[peerId].conn = conn;

    conn.on('open', () => {
        if (STATE.isHost) {
            const others = Object.keys(STATE.peers).filter(id => id !== peerId && id !== STATE.roomId);
            if (others.length > 0) conn.send({ type: 'peer-list', peers: others });
        }
    });

    conn.on('data', data => {
        if (data.type === 'bell') playBell();
        if (data.type === 'peer-list') {
            data.peers.forEach(id => { if (id !== STATE.myPeerId) connectToPeer(id); });
        }
    });
    conn.on('close', () => removePeer(peerId));
}

function addRemoteVideo(peerId, stream) {
    if (document.getElementById(`container-${peerId}`)) return;
    const div = document.createElement('div');
    div.id = `container-${peerId}`;
    div.className = 'video-card';
    div.innerHTML = `
        <video id="video-${peerId}" autoplay playsinline></video>
        <div class="name-tag">مشارك</div>
        <div class="overlay-controls">
            <button class="icon-btn sm mute-remote-btn" onclick="toggleRemoteMute('${peerId}', this)" title="كتم الصوت">
                <span class="material-icons-round">volume_up</span>
            </button>
        </div>
    `;
    videoGrid.appendChild(div);
    const video = div.querySelector('video');
    video.srcObject = stream;

    // Remote Video Audio Check
    // Ensure muted is FALSE for remote
    video.muted = false;
    // Attempt play
    video.play().catch(e => console.log('Remote play error', e));
}

function removePeer(peerId) {
    if (STATE.peers[peerId]) delete STATE.peers[peerId];
    const el = document.getElementById(`container-${peerId}`);
    if (el) el.remove();
}

// --- UI Functions ---

function setupUI() {
    document.getElementById('copyLinkBtn').onclick = () => {
        navigator.clipboard.writeText(window.location.href);
        showToast("تم نسخ الرابط!");
    };

    // Fix Mic Toggle
    toggleMicBtn.onclick = () => {
        STATE.micEnabled = !STATE.micEnabled;
        setTrackState(STATE.rawStream, 'audio', STATE.micEnabled);
        updateBtnState(toggleMicBtn, STATE.micEnabled, 'mic', 'mic_off');
    };

    toggleCamBtn.onclick = () => {
        STATE.camEnabled = !STATE.camEnabled;
        setTrackState(STATE.rawStream, 'video', STATE.camEnabled);
        updateBtnState(toggleCamBtn, STATE.camEnabled, 'videocam', 'videocam_off');
    };

    bellBtn.onclick = () => {
        Object.values(STATE.peers).forEach(p => p.conn && p.conn.open && p.conn.send({ type: 'bell' }));
        playBell();
    };

    // Filter Toggle
    filterBtn.onclick = toggleFilter;

    // Leave Button
    leaveBtn.onclick = () => {
        if (confirm('هل تريد مغادرة المكالمة؟')) {
            window.location.href = "https://google.com"; // Or close tab
        }
    };

    settingsBtn.onclick = () => {
        settingsModal.classList.remove('hidden');
        populateCameraSelect();
    };
    closeSettingsBtn.onclick = () => settingsModal.classList.add('hidden');

    qualityBtns.forEach(btn => {
        btn.onclick = () => {
            qualityBtns.forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            STATE.quality = btn.dataset.quality;
            startStream();
        };
    });

    cameraSelect.onchange = (e) => {
        STATE.currentCamId = e.target.value;
        startStream();
    };
}

function updateBtnState(btn, isActive, iconInfo, iconOff) {
    const icon = btn.querySelector('span');
    icon.textContent = isActive ? iconInfo : iconOff;
    btn.classList.toggle('active-off', !isActive);
}

async function populateCameraSelect() {
    cameraSelect.innerHTML = '';
    const devices = await navigator.mediaDevices.enumerateDevices();
    const videoDevices = devices.filter(d => d.kind === 'videoinput');
    videoDevices.forEach(dev => {
        const option = document.createElement('option');
        option.value = dev.deviceId;
        option.textContent = dev.label || `Camera ${cameraSelect.length + 1}`;
        if (STATE.currentCamId && dev.deviceId === STATE.currentCamId) option.selected = true;
        cameraSelect.appendChild(option);
    });
}

function playBell() {
    bellSound.currentTime = 0;
    bellSound.play().catch(() => { });
    bellBtn.style.transform = 'scale(1.2)';
    setTimeout(() => bellBtn.style.transform = 'scale(1)', 200);
}

function showToast(msg = "تم") {
    toast.textContent = msg;
    toast.classList.remove('hidden');
    setTimeout(() => toast.classList.add('hidden'), 3000);
}

// Global scope
window.toggleRemoteMute = (peerId, btn) => {
    const video = document.getElementById(`video-${peerId}`);
    if (video) {
        video.muted = !video.muted;
        const icon = btn.querySelector('span');
        icon.textContent = video.muted ? 'volume_off' : 'volume_up';
        btn.style.background = video.muted ? 'var(--danger)' : '';
    }
};

init();
