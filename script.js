// --- Config & State ---
// Generating a random ID if not in URL, but ideally we use room IDs.
// For mesh, every user connects to everyone. 
// We'll use a hash to denote the "Room". Since PeerJS uses specific IDs, 
// we need a discovery mechanism or a deterministic ID system.
// Simple approach for serverless mesh: 
// The "Room" is just a shared prefix. BUT without a signaling server that supports rooms, 
// we usually need manual connection or a known list of peers.
// OPTION: We'll use the PeerJS public server. 
// To make it "Room" based without a backend, we can't easily discover who is in the room.
// HACK for "No Backend": 
// The user who "Links" everyone is the "Host"? No, we want mesh.
// SOLUTION: 
// 1. User generates a random Room ID. 
// 2. When they join, they get a Peer ID = `${RoomID}-${RandomSuffix}`.
// 3. BUT how do they know who else is there?
//    They don't... unless we use a hack like trying to connect to `${RoomID}-1`, `${RoomID}-2`...
//    OR we assume the user is sharing their SPECIFIC PeerID.
//    
// RE-READ REQUEST: "Make entry between members via link".
// Best UX:
// User A opens app -> Generates RoomID -> Shares Link.
// User B clicks Link -> Joins.
// Since we don't have a room server, we have to broadcast "I am here" to *someone*.
// 
// Let's use the PeerJS `connect` feature. 
// We will assign deterministic IDs or a "Host" strategy?
// Mesh is hard without a server list.
// 
// IMPROVED STRATEGY:
// We will use a consistent "Room ID" as the base.
// But we need to know successful connections.
// 
// Let's try this: 
// The first joiner could be "host" (ID = RoomID).
// Others join and connect to "RoomID". 
// The "Host" then sends them the list of *other* peers to connect to (Mesh).
// This is a "Star-then-Mesh" approach.
// 
// User 1: ID = `ROOM_ABC`
// User 2: Connects to `ROOM_ABC`.
// User 1 sends User 2: "Welcome, also connect to [User 3, User 4]" (if any).
// This requires User 1 to stay online. If User 1 leaves, entry breaks for new users. 
// For a study group of 4 friends, this is acceptable. One person "Starts" the call.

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
    isHost: false, // If my ID == roomId
    currentStream: null,
    peers: {}, // { peerId: { call, conn, videoElem } }
    quality: '480', // default
    currentCamId: null,
    micEnabled: true,
    camEnabled: true
};

// --- DOM Elements ---
const videoGrid = document.getElementById('videoGrid');
const roomIdDisplay = document.getElementById('roomIdDisplay');
const toggleCamBtn = document.getElementById('toggleCamBtn');
const toggleMicBtn = document.getElementById('toggleMicBtn');
const bellBtn = document.getElementById('bellBtn');
const settingsBtn = document.getElementById('settingsBtn');
const settingsModal = document.getElementById('settingsModal');
const closeSettingsBtn = document.getElementById('closeSettingsBtn');
const cameraSelect = document.getElementById('cameraSelect');
const qualityBtns = document.querySelectorAll('.quality-btn');
const toast = document.getElementById('toast');
const bellSound = document.getElementById('bellSound');

// --- Initialization ---

function getRoomIdFromHash() {
    const hash = window.location.hash.substring(1);
    if (hash) return hash;
    // Generate new room ID
    const newId = Math.random().toString(36).substring(2, 36); // Short random string
    window.location.hash = newId;
    return newId;
}

async function init() {
    STATE.roomId = getRoomIdFromHash();
    roomIdDisplay.textContent = `غرفة: ${STATE.roomId}`;

    // Setup UI Events
    setupUI();

    // Get initial media
    await startStream();

    // Initialize Peer
    initPeer();
}

async function startStream() {
    const constraints = {
        video: {
            ...PREDEFINED_QUALITY[STATE.quality],
            deviceId: STATE.currentCamId ? { exact: STATE.currentCamId } : undefined
        },
        audio: true
    };

    try {
        if (STATE.currentStream) {
            STATE.currentStream.getTracks().forEach(t => t.stop());
        }
        const stream = await navigator.mediaDevices.getUserMedia(constraints);
        STATE.currentStream = stream;
        
        // Sync toggle states
        stream.getAudioTracks()[0].enabled = STATE.micEnabled;
        stream.getVideoTracks()[0].enabled = STATE.camEnabled;

        // Display local video
        addLocalVideo(stream);

        // Replace track for existing peers
        replaceTracksForPeers(stream);

    } catch (err) {
        console.error("Error accessing media:", err);
        alert("لا يمكن الوصول للكاميرا أو المايكروفون. يرجى التأكد من الصلاحيات.");
    }
}

function addLocalVideo(stream) {
    let videoContainer = document.getElementById('localVideoContainer');
    let video = document.getElementById('localVideo');

    if (!videoContainer) {
        videoContainer = document.createElement('div');
        videoContainer.id = 'localVideoContainer';
        videoContainer.className = 'video-card';
        videoContainer.innerHTML = `
            <video id="localVideo" autoplay playsinline muted></video>
            <div class="name-tag">أنت</div>
        `;
        videoGrid.prepend(videoContainer);
        video = videoContainer.querySelector('video');
    }
    video.srcObject = stream;
}

function replaceTracksForPeers(newStream) {
    const videoTrack = newStream.getVideoTracks()[0];
    const audioTrack = newStream.getAudioTracks()[0];

    Object.values(STATE.peers).forEach(peerObj => {
        if (peerObj.call && peerObj.call.peerConnection) {
            const senders = peerObj.call.peerConnection.getSenders();
            const videoSender = senders.find(s => s.track && s.track.kind === 'video');
            const audioSender = senders.find(s => s.track && s.track.kind === 'audio');
            
            if (videoSender && videoTrack) videoSender.replaceTrack(videoTrack);
            if (audioSender && audioTrack) audioSender.replaceTrack(audioTrack);
        }
    });
}

// --- PeerJS Logic ---

function initPeer() {
    // We try to grab the RoomID as our PeerID first. 
    // If it's taken, it means the Host is there, so we join as a guest.
    
    // Attempt 1: Try to be the Host
    const peer = new Peer(STATE.roomId, {
        debug: 2
    });

    peer.on('open', (id) => {
        console.log('Opened as Host:', id);
        STATE.isHost = true;
        STATE.myPeerId = id;
    });

    peer.on('error', (err) => {
        if (err.type === 'unavailable-id') {
            // Room ID taken, so we are a guest.
            // Create a random ID and connect to the Host (RoomID).
            console.log('Host exists, joining as guest...');
            initGuest();
        } else {
            console.error('Peer error:', err);
        }
    });

    setupPeerEvents(peer);
}

function initGuest() {
    const peer = new Peer(null, {
        debug: 2
    });

    peer.on('open', (id) => {
        console.log('Opened as Guest:', id);
        STATE.myPeerId = id;
        
        // Connect to Host
        connectToPeer(STATE.roomId, peer);
    });

    setupPeerEvents(peer);
}

function setupPeerEvents(peer) {
    STATE.peerInstance = peer;

    // Incoming Call (Video)
    peer.on('call', (call) => {
        console.log('Incoming call from:', call.peer);
        call.answer(STATE.currentStream);
        handleCall(call);
    });

    // Incoming Data (Bell, Metadata)
    peer.on('connection', (conn) => {
        console.log('Incoming connection from:', conn.peer);
        handleDataConnection(conn);
    });
}

function connectToPeer(peerId, peerInstance = STATE.peerInstance) {
    if (STATE.peers[peerId]) return; // Already connected

    console.log('Connecting to:', peerId);

    // 1. Data Connection
    const conn = peerInstance.connect(peerId);
    handleDataConnection(conn);

    // 2. Media Call
    const call = peerInstance.call(peerId, STATE.currentStream);
    handleCall(call);
}

function handleCall(call) {
    const peerId = call.peer;
    
    // Store call reference
    if (!STATE.peers[peerId]) STATE.peers[peerId] = {};
    STATE.peers[peerId].call = call;

    call.on('stream', (remoteStream) => {
        addRemoteVideo(peerId, remoteStream);
    });

    call.on('close', () => {
        removePeer(peerId);
    });

    call.on('error', (err) => {
        console.error('Call error:', err);
        removePeer(peerId);
    });
}

function handleDataConnection(conn) {
    const peerId = conn.peer;

    if (!STATE.peers[peerId]) STATE.peers[peerId] = {};
    STATE.peers[peerId].conn = conn;

    conn.on('open', () => {
        // If I am Host, send list of other peers to this new guest
        if (STATE.isHost) {
            const otherPeers = Object.keys(STATE.peers).filter(id => id !== peerId && id !== STATE.roomId);
            if (otherPeers.length > 0) {
                conn.send({ type: 'peer-list', peers: otherPeers });
            }
        }
    });

    conn.on('data', (data) => {
        console.log('Data from', peerId, data);
        
        if (data.type === 'bell') {
            playBell();
        }

        if (data.type === 'peer-list') {
            // Connect to other peers in the mesh
            data.peers.forEach(otherId => {
                if (otherId !== STATE.myPeerId) connectToPeer(otherId);
            });
        }
    });

    conn.on('close', () => removePeer(peerId));
}

function addRemoteVideo(peerId, stream) {
    const existing = document.getElementById(`container-${peerId}`);
    if (existing) return;

    const div = document.createElement('div');
    div.id = `container-${peerId}`;
    div.className = 'video-card';
    div.innerHTML = `
        <video id="video-${peerId}" autoplay playsinline></video>
        <div class="name-tag">مشارك</div>
        <div class="overlay-controls">
            <button class="icon-btn sm mute-remote-btn" onclick="toggleRemoteMute('${peerId}', this)" title="كتم الصوت محلياً">
                <span class="material-icons-round">volume_up</span>
            </button>
        </div>
    `;

    videoGrid.appendChild(div);
    const video = div.querySelector('video');
    
    // Add remote mirror class if needed, checking style.css usually we don't mirror remote
    video.classList.add('remote');
    video.srcObject = stream;
}

function removePeer(peerId) {
    if (STATE.peers[peerId]) {
        delete STATE.peers[peerId];
    }
    const el = document.getElementById(`container-${peerId}`);
    if (el) el.remove();
}


// --- UI Functions ---

function setupUI() {
    // Copy Link
    document.getElementById('copyLinkBtn').onclick = () => {
        const url = window.location.href;
        navigator.clipboard.writeText(url).then(() => {
            showToast();
        });
    };

    // Toggle Mic
    toggleMicBtn.onclick = () => {
        STATE.micEnabled = !STATE.micEnabled;
        if (STATE.currentStream) {
            STATE.currentStream.getAudioTracks()[0].enabled = STATE.micEnabled;
        }
        updateBtnState(toggleMicBtn, STATE.micEnabled, 'mic', 'mic_off');
    };

    // Toggle Cam
    toggleCamBtn.onclick = () => {
        STATE.camEnabled = !STATE.camEnabled;
        if (STATE.currentStream) {
            STATE.currentStream.getVideoTracks()[0].enabled = STATE.camEnabled;
        }
        updateBtnState(toggleCamBtn, STATE.camEnabled, 'videocam', 'videocam_off');
    };

    // Bell
    bellBtn.onclick = () => {
        // Send to all
        Object.values(STATE.peers).forEach(p => {
            if (p.conn && p.conn.open) {
                p.conn.send({ type: 'bell' });
            }
        });
        // Play locally too? Maybe just a feedback sound
        playBell();
    };

    // Settings
    settingsBtn.onclick = () => {
        settingsModal.classList.remove('hidden');
        populateCameraSelect();
    };
    closeSettingsBtn.onclick = () => {
        settingsModal.classList.add('hidden');
    };

    // Quality Selection
    qualityBtns.forEach(btn => {
        btn.onclick = () => {
            qualityBtns.forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            STATE.quality = btn.dataset.quality;
            startStream(); // Restart with new constraints
        };
    });

    // Camera Selection
    cameraSelect.onchange = (e) => {
        STATE.currentCamId = e.target.value;
        startStream(); // Restart with new cam
    };
}

function updateBtnState(btn, isActive, iconInfo, iconOff) {
    const icon = btn.querySelector('span');
    if (isActive) {
        btn.classList.remove('active-off');
        icon.textContent = iconInfo;
    } else {
        btn.classList.add('active-off');
        icon.textContent = iconOff;
    }
}

async function populateCameraSelect() {
    cameraSelect.innerHTML = '';
    const devices = await navigator.mediaDevices.enumerateDevices();
    const videoDevices = devices.filter(d => d.kind === 'videoinput');
    
    videoDevices.forEach(dev => {
        const option = document.createElement('option');
        option.value = dev.deviceId;
        option.textContent = dev.label || `Camera ${cameraSelect.length + 1}`;
        if (STATE.currentCamId && dev.deviceId === STATE.currentCamId) {
            option.selected = true;
        }
        cameraSelect.appendChild(option);
    });
}

// Global scope for onclick html
window.toggleRemoteMute = (peerId, btn) => {
    const video = document.getElementById(`video-${peerId}`);
    if (video) {
        video.muted = !video.muted;
        const icon = btn.querySelector('span');
        icon.textContent = video.muted ? 'volume_off' : 'volume_up';
        if (video.muted) {
            btn.style.background = 'var(--danger)';
        } else {
            btn.style.background = '';
        }
    }
};

function playBell() {
    bellSound.currentTime = 0;
    bellSound.play().catch(e => console.log('Audio autoplay blocked', e));
    
    // Visual feedback
    bellBtn.style.transform = 'scale(1.2)';
    setTimeout(() => bellBtn.style.transform = 'scale(1)', 200);
}

function showToast() {
    toast.classList.remove('hidden');
    setTimeout(() => toast.classList.add('hidden'), 3000);
}

// Start
init();
