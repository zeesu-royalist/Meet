const ICE_SERVERS = [
  {
    urls: [
      "stun:stun.l.google.com:19302",
      "stun:stun1.l.google.com:19302",
      "stun:stun2.l.google.com:19302",
      "stun:stun3.l.google.com:19302",
      "stun:stun4.l.google.com:19302",
      "stun:global.stun.twilio.com:3478",
      "stun:stun.services.mozilla.com",
    ],
  },
];

class PeerService {
  constructor() {
    this.peer = null;
    this.candidateQueue = [];
    this.remoteId = null;
  }

  initPeer(remoteId = null) {
    this.closePeer();
    this.candidateQueue = [];
    this.remoteId = remoteId;
    this.peer = new RTCPeerConnection({
      iceServers: ICE_SERVERS,
    });
    return this.peer;
  }

  async getOffer() {
    if (!this.peer) this.initPeer(this.remoteId);
    const pc = this.peer;
    const offer = await pc.createOffer();
    if (this.peer !== pc || pc.signalingState !== "stable") {
      return null;
    }
    await pc.setLocalDescription(new RTCSessionDescription(offer));
    return pc.localDescription || offer;
  }

  async getAnswer(offer) {
    if (!this.peer) this.initPeer(this.remoteId);
    const pc = this.peer;
    if (pc.signalingState === "have-local-offer") {
      await pc.setLocalDescription({ type: "rollback" });
    }
    if (this.peer !== pc || pc.signalingState === "closed") return null;
    await pc.setRemoteDescription(new RTCSessionDescription(offer));
    await this.flushCandidateQueue();
    if (this.peer !== pc || pc.signalingState === "closed") return null;
    const ans = await pc.createAnswer();
    if (this.peer !== pc || pc.signalingState === "closed") return null;
    await pc.setLocalDescription(new RTCSessionDescription(ans));
    return pc.localDescription || ans;
  }

  async setRemoteAnswer(ans) {
    const pc = this.peer;
    if (!pc || pc.signalingState === "closed") return false;
    if (pc.signalingState === "have-local-offer") {
      await pc.setRemoteDescription(new RTCSessionDescription(ans));
      await this.flushCandidateQueue();
      return true;
    }
    return false;
  }

  async setLocalDescription(ans) {
    return this.setRemoteAnswer(ans);
  }

  async addIceCandidate(candidate, ignoreError = false) {
    if (!this.peer || !candidate) return;
    if (this.peer.remoteDescription && this.peer.remoteDescription.type) {
      try {
        await this.peer.addIceCandidate(new RTCIceCandidate(candidate));
      } catch (e) {
        if (!ignoreError) {
          console.error("Error adding ice candidate:", e);
        }
      }
    } else {
      // Queue candidate if remote description is not set yet
      this.candidateQueue.push(candidate);
    }
  }

  async flushCandidateQueue() {
    if (
      this.peer &&
      this.peer.remoteDescription &&
      this.peer.remoteDescription.type &&
      this.candidateQueue.length > 0
    ) {
      const candidates = [...this.candidateQueue];
      this.candidateQueue = [];
      for (const candidate of candidates) {
        try {
          await this.peer.addIceCandidate(new RTCIceCandidate(candidate));
        } catch (e) {
          console.error("Error flushing candidate:", e);
        }
      }
    }
  }

  closePeer() {
    if (this.peer) {
      this.peer.ontrack = null;
      this.peer.onicecandidate = null;
      this.peer.onnegotiationneeded = null;
      this.peer.oniceconnectionstatechange = null;
      this.peer.onconnectionstatechange = null;
      try {
        this.peer.close();
      } catch (e) {
        console.error("Error closing peer connection:", e);
      }
      this.peer = null;
    }
    this.candidateQueue = [];
    this.remoteId = null;
  }

  resetPeer(remoteId = null) {
    return this.initPeer(remoteId);
  }
}

const peerServiceInstance = new PeerService();
export default peerServiceInstance;

