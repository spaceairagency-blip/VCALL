const DEFAULT_SUPABASE_URL = "https://miyzyhbepdtaobrfmbth.supabase.co";
const DEFAULT_SUPABASE_ANON_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im1peXp5aGJlcGR0YW9icmZtYnRoIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODM1OTI3OTcsImV4cCI6MjA5OTE2ODc5N30.v98zOvG12tuT0hkgYqbVDjRSYAWWa63vj0YIqXx_LUI";

const DEFAULT_ICE_SERVERS = [
  { urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] },
];

const STORAGE = {
  name: "secure-audio-call:display-name",
  clientId: "secure-audio-call:tab-client-id",
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const els = {
  displayName: document.querySelector("#display-name"),
  statusPill: document.querySelector("#status-pill"),
  statusText: document.querySelector("#status-text"),
  createRoom: document.querySelector("#create-room"),
  joinRoom: document.querySelector("#join-room"),
  joinCode: document.querySelector("#join-code"),
  roomSecret: document.querySelector("#room-secret"),
  currentRoom: document.querySelector("#current-room"),
  roomCodeText: document.querySelector("#room-code-text"),
  copyRoomCode: document.querySelector("#copy-room-code"),
  startAudio: document.querySelector("#start-audio"),
  muteAudio: document.querySelector("#mute-audio"),
  leaveRoom: document.querySelector("#leave-room"),
  participantsList: document.querySelector("#participants-list"),
  remoteAudio: document.querySelector("#remote-audio"),
  micMeter: document.querySelector("#mic-meter"),
  activityLog: document.querySelector("#activity-log"),
  clearLog: document.querySelector("#clear-log"),
};

let db = null;
let channel = null;
let currentRoom = null;
let currentUserId = getOrCreateClientId();
let members = new Map();
let peers = new Map();
let localStream = null;
let muted = false;
let meterFrame = 0;
let audioContext = null;
let joinedAt = new Date().toISOString();

document.addEventListener("DOMContentLoaded", () => {
  hydrateForm();
  bindEvents();
  refreshIcons();
  renderParticipants();
  setStatus("Connecting", "busy");
  log("No database setup needed. Supabase Realtime will relay encrypted call setup messages.", "ok");
  connectSupabase();
});

window.addEventListener("beforeunload", () => {
  leaveCurrentRoom({ keepMic: false, notify: true });
});

function bindEvents() {
  els.createRoom.addEventListener("click", createRoom);
  els.joinRoom.addEventListener("click", joinRoom);
  els.startAudio.addEventListener("click", startLocalAudio);
  els.muteAudio.addEventListener("click", toggleMute);
  els.leaveRoom.addEventListener("click", () => leaveCurrentRoom({ keepMic: false, notify: true }));
  els.copyRoomCode.addEventListener("click", copyInvite);
  els.clearLog.addEventListener("click", () => {
    els.activityLog.replaceChildren();
  });

  els.joinCode.addEventListener("input", () => {
    const parsed = parseInviteText(els.joinCode.value);
    if (parsed.secret && !els.roomSecret.value.trim()) {
      els.roomSecret.value = parsed.secret;
    }
    els.joinCode.value = formatRoomCode(parsed.code);
  });

  els.displayName.addEventListener("change", saveForm);
  els.displayName.addEventListener("input", updatePresence);
}

function hydrateForm() {
  els.displayName.value = localStorage.getItem(STORAGE.name) || "";
}

function saveForm() {
  localStorage.setItem(STORAGE.name, getDisplayName());
}

async function connectSupabase() {
  saveForm();

  if (!window.supabase) {
    setStatus("Supabase library missing", "error");
    log("The Supabase script did not load. Check the internet connection and refresh.", "error");
    return;
  }

  if (!crypto?.subtle) {
    setStatus("Crypto unavailable", "error");
    log("This browser cannot use Web Crypto here. Open the app in a modern browser.", "error");
    return;
  }

  try {
    setStatus("Connecting", "busy");
    db = window.supabase.createClient(DEFAULT_SUPABASE_URL, DEFAULT_SUPABASE_ANON_KEY, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
      realtime: {
        params: { eventsPerSecond: 20 },
      },
    });

    setRoomButtons(true);
    setStatus("Ready", "ready");
    log("Connected to Supabase Realtime. Create a room or paste an invite.", "ok");
  } catch (error) {
    setStatus("Connection failed", "error");
    log(readableError(error), "error");
  }
}

async function createRoom() {
  if (!ensureReady()) return;

  const code = generateRoomCode();
  const secret = generateRoomSecret();
  els.joinCode.value = formatRoomCode(code);
  els.roomSecret.value = secret;

  await leaveCurrentRoom({ keepMic: true, notify: true });
  await enterRoom(code, secret);
  log("Secure room created. Copy the invite and share it privately.", "ok");
}

async function joinRoom() {
  if (!ensureReady()) return;

  const parsed = parseInviteText(els.joinCode.value);
  const code = normalizeRoomCode(parsed.code);
  const secret = (parsed.secret || els.roomSecret.value).trim();

  if (code.length < 12) {
    log("Enter a complete invite code.", "warn");
    return;
  }

  if (secret.length < 10) {
    log("Enter the call key too. It should be at least 10 characters.", "warn");
    return;
  }

  els.joinCode.value = formatRoomCode(code);
  els.roomSecret.value = secret;
  await leaveCurrentRoom({ keepMic: true, notify: true });
  await enterRoom(code, secret);
}

async function enterRoom(code, secret) {
  try {
    setStatus("Preparing room", "busy");
    const cryptoRoom = await deriveRoomCrypto(code, secret);

    currentRoom = {
      code,
      secret,
      topic: cryptoRoom.topic,
      key: cryptoRoom.key,
    };

    joinedAt = new Date().toISOString();
    members.clear();
    closeAllPeers();
    await subscribeToRoom();

    els.currentRoom.hidden = false;
    els.roomCodeText.textContent = buildInviteText();
    els.startAudio.disabled = false;
    els.leaveRoom.disabled = false;
    setStatus("In room", "ready");
    renderParticipants();
  } catch (error) {
    setStatus("Room failed", "error");
    log(readableError(error), "error");
  }
}

async function subscribeToRoom() {
  if (!currentRoom) return;

  channel = db.channel(currentRoom.topic, {
    config: {
      broadcast: { ack: true, self: false },
      presence: { key: currentUserId },
    },
  });

  channel
    .on("broadcast", { event: "signal" }, handleEncryptedSignal)
    .on("presence", { event: "sync" }, handlePresenceSync)
    .on("presence", { event: "join" }, handlePresenceSync)
    .on("presence", { event: "leave" }, handlePresenceSync)
    .subscribe(async (status) => {
      if (status === "SUBSCRIBED") {
        try {
          await updatePresence();
          await sendSignal("ready", null, { audio: Boolean(localStream), name: getDisplayName() });
          setStatus("In room", "ready");
          log("Room joined. Signaling is encrypted with the call key.", "ok");
        } catch (error) {
          setStatus("Room connection failed", "error");
          log(readableError(error), "error");
        }
      }

      if (status === "CHANNEL_ERROR") {
        setStatus("Room connection failed", "error");
        log("Realtime channel failed. Check the network connection and refresh.", "error");
      }
    });
}

async function leaveCurrentRoom({ keepMic = false, notify = false } = {}) {
  if (!currentRoom) {
    if (!keepMic) stopLocalAudio();
    return;
  }

  try {
    if (notify && channel) {
      await sendSignal("leave", null, {});
      await channel.untrack();
    }
  } catch (error) {
    log(readableError(error), "warn");
  }

  if (channel && db) {
    await db.removeChannel(channel);
  }

  channel = null;
  currentRoom = null;
  members.clear();
  closeAllPeers();
  els.currentRoom.hidden = true;
  els.roomCodeText.textContent = "--";
  els.startAudio.disabled = true;
  els.leaveRoom.disabled = true;

  if (!keepMic) stopLocalAudio();
  if (keepMic) els.muteAudio.disabled = !localStream;

  renderParticipants();
  if (db) setStatus("Ready", "ready");
}

async function handleEncryptedSignal({ payload }) {
  if (!currentRoom || !payload?.data || !payload?.iv) return;

  try {
    const signal = await decryptSignal(payload);
    if (signal.senderId === currentUserId) return;
    if (signal.targetId && signal.targetId !== currentUserId) return;

    if (signal.kind === "ready") {
      rememberEncryptedMember(signal.senderId, signal.payload?.name, signal.payload?.audio);
      if (localStream && shouldInitiateWith(signal.senderId)) queueOffer(signal.senderId);
      renderParticipants();
      return;
    }

    if (signal.kind === "leave") {
      closePeer(signal.senderId);
      members.delete(signal.senderId);
      renderParticipants();
      return;
    }

    if (signal.kind === "offer") {
      await acceptOffer(signal.senderId, signal.payload);
      return;
    }

    if (signal.kind === "answer") {
      await acceptAnswer(signal.senderId, signal.payload);
      return;
    }

    if (signal.kind === "ice") {
      await acceptIce(signal.senderId, signal.payload);
    }
  } catch (error) {
    log("A room message could not be decrypted. The call key may not match.", "warn");
  }
}

function handlePresenceSync() {
  if (!channel) return;

  const state = channel.presenceState();
  const nextMembers = new Map();

  for (const [presenceKey, entries] of Object.entries(state)) {
    const latest = entries[entries.length - 1] || {};
    const userId = latest.userId || presenceKey;
    nextMembers.set(userId, {
      user_id: userId,
      display_name: latest.displayName || members.get(userId)?.display_name || "Guest",
      audio: Boolean(latest.audio),
      muted: Boolean(latest.muted),
      joined_at: latest.joinedAt || new Date().toISOString(),
    });
  }

  for (const userId of members.keys()) {
    if (nextMembers.has(userId) || userId === currentUserId) continue;
    closePeer(userId);
  }

  members = nextMembers;
  if (currentUserId && !members.has(currentUserId)) {
    members.set(currentUserId, selfMember());
  }

  renderParticipants();
  connectToKnownMembers();
}

function rememberEncryptedMember(userId, name, audio) {
  if (!userId || userId === currentUserId) return;
  const existing = members.get(userId);
  members.set(userId, {
    user_id: userId,
    display_name: name || existing?.display_name || "Guest",
    audio: Boolean(audio ?? existing?.audio),
    muted: Boolean(existing?.muted),
    joined_at: existing?.joined_at || new Date().toISOString(),
  });
}

async function updatePresence() {
  if (!channel || !currentRoom) return;
  try {
    await channel.track(selfMember());
  } catch (error) {
    log(readableError(error), "warn");
  }
}

function selfMember() {
  return {
    userId: currentUserId,
    displayName: getDisplayName(),
    audio: Boolean(localStream),
    muted,
    joinedAt,
  };
}

async function startLocalAudio() {
  if (!currentRoom) {
    log("Join or create a room before starting audio.", "warn");
    return;
  }

  if (localStream) {
    log("Microphone is already active.", "warn");
    return;
  }

  try {
    setStatus("Opening microphone", "busy");
    localStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: false,
    });

    muted = false;
    els.muteAudio.disabled = false;
    els.muteAudio.setAttribute("aria-pressed", "false");
    els.muteAudio.querySelector("span").textContent = "Mute";
    startMicMeter(localStream);

    for (const [remoteId, peer] of peers.entries()) {
      addLocalTracks(peer.pc);
      if (shouldInitiateWith(remoteId)) queueOffer(remoteId);
    }

    await updatePresence();
    await sendSignal("ready", null, { audio: true, name: getDisplayName() });
    connectToKnownMembers();
    setStatus("Audio live", "ready");
    log("Microphone is live. WebRTC encrypts the audio stream between peers.", "ok");
    renderParticipants();
  } catch (error) {
    setStatus("Microphone blocked", "error");
    log(readableError(error), "error");
  }
}

function stopLocalAudio() {
  if (localStream) {
    for (const track of localStream.getTracks()) track.stop();
  }
  localStream = null;
  muted = false;
  els.muteAudio.disabled = true;
  els.muteAudio.setAttribute("aria-pressed", "false");
  els.muteAudio.querySelector("span").textContent = "Mute";
  stopMicMeter();
  updatePresence();
}

async function toggleMute() {
  if (!localStream) return;
  muted = !muted;
  for (const track of localStream.getAudioTracks()) {
    track.enabled = !muted;
  }
  els.muteAudio.setAttribute("aria-pressed", String(muted));
  els.muteAudio.querySelector("span").textContent = muted ? "Unmute" : "Mute";
  await updatePresence();
  log(muted ? "Microphone muted." : "Microphone unmuted.", muted ? "warn" : "ok");
  renderParticipants();
}

function connectToKnownMembers() {
  if (!currentRoom || !localStream) return;

  for (const userId of members.keys()) {
    if (userId === currentUserId) continue;
    ensurePeer(userId);
    if (shouldInitiateWith(userId)) queueOffer(userId);
  }
}

function ensurePeer(remoteId) {
  if (peers.has(remoteId)) return peers.get(remoteId);

  const pc = new RTCPeerConnection({ iceServers: parseIceServers() });
  const peer = {
    pc,
    makingOffer: false,
    offerTimer: 0,
    remoteStream: new MediaStream(),
    audio: createRemoteAudio(remoteId),
  };

  peers.set(remoteId, peer);
  addLocalTracks(pc);

  pc.onicecandidate = ({ candidate }) => {
    if (candidate) sendSignal("ice", remoteId, serializeCandidate(candidate));
  };

  pc.ontrack = (event) => {
    const [stream] = event.streams;
    if (stream) {
      peer.audio.srcObject = stream;
    } else {
      peer.remoteStream.addTrack(event.track);
      peer.audio.srcObject = peer.remoteStream;
    }
    renderParticipants();
  };

  pc.onconnectionstatechange = () => {
    const state = pc.connectionState;
    if (state === "connected") log(`${memberName(remoteId)} connected.`, "ok");
    if (state === "failed") {
      log(`${memberName(remoteId)} connection failed. Trying again.`, "warn");
      pc.restartIce?.();
      if (shouldInitiateWith(remoteId)) queueOffer(remoteId);
    }
    if (state === "closed" || state === "disconnected" || state === "failed") renderParticipants();
  };

  return peer;
}

function addLocalTracks(pc) {
  if (!localStream) return;
  const existingTrackIds = new Set(pc.getSenders().map((sender) => sender.track?.id).filter(Boolean));
  for (const track of localStream.getTracks()) {
    if (!existingTrackIds.has(track.id)) {
      pc.addTrack(track, localStream);
    }
  }
}

function queueOffer(remoteId) {
  const peer = ensurePeer(remoteId);
  window.clearTimeout(peer.offerTimer);
  peer.offerTimer = window.setTimeout(() => makeOffer(remoteId), 180);
}

async function makeOffer(remoteId) {
  const peer = ensurePeer(remoteId);
  const { pc } = peer;

  if (peer.makingOffer || pc.signalingState !== "stable") return;

  try {
    peer.makingOffer = true;
    const offer = await pc.createOffer({
      offerToReceiveAudio: true,
      offerToReceiveVideo: false,
    });
    await pc.setLocalDescription(offer);
    await sendSignal("offer", remoteId, serializeDescription(pc.localDescription));
    log(`Calling ${memberName(remoteId)}.`, "ok");
  } finally {
    peer.makingOffer = false;
  }
}

async function acceptOffer(remoteId, offer) {
  const peer = ensurePeer(remoteId);
  const { pc } = peer;
  const collision = peer.makingOffer || pc.signalingState !== "stable";

  if (collision && shouldInitiateWith(remoteId)) {
    log(`Ignoring a crossed offer from ${memberName(remoteId)}.`, "warn");
    return;
  }

  await pc.setRemoteDescription(new RTCSessionDescription(offer));
  addLocalTracks(pc);
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  await sendSignal("answer", remoteId, serializeDescription(pc.localDescription));
  log(`Answered ${memberName(remoteId)}.`, "ok");
}

async function acceptAnswer(remoteId, answer) {
  const peer = ensurePeer(remoteId);
  if (peer.pc.signalingState !== "have-local-offer") return;
  await peer.pc.setRemoteDescription(new RTCSessionDescription(answer));
}

async function acceptIce(remoteId, candidate) {
  const peer = ensurePeer(remoteId);
  if (!candidate || !candidate.candidate) return;
  await peer.pc.addIceCandidate(new RTCIceCandidate(candidate));
}

function closePeer(remoteId) {
  const peer = peers.get(remoteId);
  if (!peer) return;
  window.clearTimeout(peer.offerTimer);
  peer.pc.close();
  peer.audio.remove();
  peers.delete(remoteId);
  renderParticipants();
}

function closeAllPeers() {
  for (const remoteId of Array.from(peers.keys())) closePeer(remoteId);
}

async function sendSignal(kind, targetId, payload) {
  if (!channel || !currentRoom) return;

  const encrypted = await encryptSignal({
    v: 1,
    senderId: currentUserId,
    targetId,
    kind,
    payload: payload || {},
    sentAt: Date.now(),
  });

  const result = await channel.send({
    type: "broadcast",
    event: "signal",
    payload: encrypted,
  });

  if (result !== "ok") {
    throw new Error("Realtime message was not accepted.");
  }
}

async function deriveRoomCrypto(code, secret) {
  const normalizedCode = normalizeRoomCode(code);
  const normalizedSecret = String(secret || "").trim();
  const salt = encoder.encode(`secure-audio-call:${normalizedCode}`);
  const baseKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode(normalizedSecret),
    "PBKDF2",
    false,
    ["deriveKey"],
  );

  const key = await crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt,
      iterations: 160000,
      hash: "SHA-256",
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );

  const topicBytes = await crypto.subtle.digest(
    "SHA-256",
    encoder.encode(`${normalizedCode}:${normalizedSecret}:topic`),
  );
  return {
    key,
    topic: `secure-audio-${toHex(new Uint8Array(topicBytes)).slice(0, 48)}`,
  };
}

async function encryptSignal(signal) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = encoder.encode(JSON.stringify(signal));
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, currentRoom.key, data);
  return {
    v: 1,
    iv: toBase64(iv),
    data: toBase64(new Uint8Array(encrypted)),
  };
}

async function decryptSignal(payload) {
  const iv = fromBase64(payload.iv);
  const encrypted = fromBase64(payload.data);
  const decrypted = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, currentRoom.key, encrypted);
  return JSON.parse(decoder.decode(decrypted));
}

function startMicMeter(stream) {
  stopMicMeter();
  audioContext = new AudioContext();
  const source = audioContext.createMediaStreamSource(stream);
  const analyser = audioContext.createAnalyser();
  const data = new Uint8Array(analyser.frequencyBinCount);
  analyser.fftSize = 256;
  source.connect(analyser);

  const tick = () => {
    analyser.getByteTimeDomainData(data);
    let peak = 0;
    for (const value of data) {
      peak = Math.max(peak, Math.abs(value - 128));
    }
    const level = Math.min(100, Math.round((peak / 64) * 100));
    els.micMeter.style.width = `${muted ? 0 : level}%`;
    meterFrame = window.requestAnimationFrame(tick);
  };

  tick();
}

function stopMicMeter() {
  if (meterFrame) window.cancelAnimationFrame(meterFrame);
  meterFrame = 0;
  els.micMeter.style.width = "0%";
  if (audioContext) audioContext.close().catch(() => {});
  audioContext = null;
}

function renderParticipants() {
  const rows = Array.from(members.values()).sort((a, b) =>
    String(a.joined_at).localeCompare(String(b.joined_at)),
  );

  if (!rows.length && currentUserId) rows.push(selfMemberForDisplay());

  els.participantsList.replaceChildren(
    ...rows.map((member) => {
      const li = document.createElement("li");
      li.className = "participant";

      const isSelf = member.user_id === currentUserId || member.userId === currentUserId;
      const userId = member.user_id || member.userId;
      const peer = peers.get(userId);
      const connected = isSelf ? Boolean(localStream) : peer?.pc.connectionState === "connected";

      const avatar = document.createElement("div");
      avatar.className = "avatar";
      avatar.textContent = initials(member.display_name || member.displayName || "Guest");

      const text = document.createElement("div");
      const strong = document.createElement("strong");
      const name = member.display_name || member.displayName || "Guest";
      strong.textContent = isSelf ? `${name} (you)` : name;
      const meta = document.createElement("span");
      meta.textContent = connected ? "Audio connected" : "Waiting for audio";
      text.append(strong, meta);

      const badge = document.createElement("span");
      badge.className = `badge ${connected ? "live" : "waiting"}`;
      badge.textContent = connected ? "Live" : "Waiting";

      li.append(avatar, text, badge);
      return li;
    }),
  );
}

function selfMemberForDisplay() {
  return {
    user_id: currentUserId,
    display_name: getDisplayName(),
    audio: Boolean(localStream),
    muted,
    joined_at: joinedAt,
  };
}

function createRemoteAudio(remoteId) {
  const audio = document.createElement("audio");
  audio.autoplay = true;
  audio.playsInline = true;
  audio.dataset.peer = remoteId;
  els.remoteAudio.append(audio);
  return audio;
}

function parseIceServers() {
  return DEFAULT_ICE_SERVERS;
}

function generateRoomCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join("");
}

function generateRoomSecret() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
  const bytes = new Uint8Array(22);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join("");
}

function normalizeRoomCode(value) {
  return String(value || "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, 16);
}

function formatRoomCode(value) {
  return normalizeRoomCode(value).replace(/(.{4})(?=.)/g, "$1-");
}

function parseInviteText(value) {
  const raw = String(value || "").trim();
  const parts = raw.split(/[|#: ]+/).filter(Boolean);
  if (parts.length >= 2) {
    return {
      code: normalizeRoomCode(parts[0]),
      secret: parts.slice(1).join(""),
    };
  }
  return { code: normalizeRoomCode(raw), secret: "" };
}

function buildInviteText() {
  if (!currentRoom) return "";
  return `${formatRoomCode(currentRoom.code)}#${currentRoom.secret}`;
}

function getDisplayName() {
  return (els.displayName.value || "Guest").trim().slice(0, 42) || "Guest";
}

function memberName(userId) {
  return members.get(userId)?.display_name || "Guest";
}

function initials(name) {
  return String(name || "G")
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase())
    .join("");
}

function shouldInitiateWith(remoteId) {
  return String(currentUserId || "") > String(remoteId || "");
}

function serializeDescription(description) {
  return {
    type: description.type,
    sdp: description.sdp,
  };
}

function serializeCandidate(candidate) {
  return {
    candidate: candidate.candidate,
    sdpMid: candidate.sdpMid,
    sdpMLineIndex: candidate.sdpMLineIndex,
    usernameFragment: candidate.usernameFragment,
  };
}

function ensureReady() {
  if (!db) {
    log("Connect to Supabase Realtime first.", "warn");
    return false;
  }
  return true;
}

function setRoomButtons(enabled) {
  els.createRoom.disabled = !enabled;
  els.joinRoom.disabled = !enabled;
}

function setStatus(text, type) {
  els.statusText.textContent = text;
  els.statusPill.classList.remove("ready", "busy", "error");
  if (type && type !== "idle") els.statusPill.classList.add(type);
}

function log(message, type = "ok") {
  const li = document.createElement("li");
  li.className = type;
  const time = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  li.textContent = `${time}  ${message}`;
  els.activityLog.prepend(li);

  while (els.activityLog.children.length > 80) {
    els.activityLog.lastElementChild.remove();
  }
}

async function copyInvite() {
  if (!currentRoom) return;
  await copyText(buildInviteText());
  log("Invite copied. Share it only with people you want in the call.", "ok");
}

async function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    await navigator.clipboard.writeText(text);
    return;
  }

  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.append(textarea);
  textarea.select();
  document.execCommand("copy");
  textarea.remove();
}

function getOrCreateClientId() {
  const existing = sessionStorage.getItem(STORAGE.clientId);
  if (existing) return existing;
  const id = crypto.randomUUID();
  sessionStorage.setItem(STORAGE.clientId, id);
  return id;
}

function toBase64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function toHex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function readableError(error) {
  if (!error) return "Something went wrong.";
  return error.message || error.details || String(error);
}

function refreshIcons() {
  if (window.lucide) window.lucide.createIcons();
}
