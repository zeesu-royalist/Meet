import React, { useEffect, useCallback, useState, useRef } from "react";
import { useParams, useNavigate, useLocation } from "react-router-dom";
import peer from "../service/peer";
import { useSocket } from "../context/SocketProvider";
import {
  ZeesuMeetLogo,
  MicIcon,
  MicOffIcon,
  VideoIcon,
  VideoOffIcon,
  ScreenShareIcon,
  ChatIcon,
  PhoneOffIcon,
  CopyIcon,
  CloseIcon,
  SendIcon,
  UsersIcon,
  ShieldCheckIcon,
} from "../components/Icons";

// Module-level session tracking so an unmounting RoomPage never closes a newly mounted RoomPage's peer singleton
let activeRoomSessionId = 0;
let pendingUnmountTimer = null;

const RoomPage = () => {
  const { roomId } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const socket = useSocket();

  const userEmail = location.state?.email || localStorage.getItem("zeesu_user_email") || "Guest User";

  const [remoteSocketId, setRemoteSocketId] = useState(null);
  const [remoteEmail, setRemoteEmail] = useState("");
  const [myStream, setMyStream] = useState(null);
  const [remoteStream, setRemoteStream] = useState(null);
  const [remoteStreamVersion, setRemoteStreamVersion] = useState(0);

  // Controls state
  const [isMicOn, setIsMicOn] = useState(true);
  const [isCameraOn, setIsCameraOn] = useState(true);
  const [isScreenSharing, setIsScreenSharing] = useState(false);
  const [remoteMicOn, setRemoteMicOn] = useState(true);
  const [remoteCameraOn, setRemoteCameraOn] = useState(true);
  const [isRemoteAudioBlocked, setIsRemoteAudioBlocked] = useState(false);

  // Chat & Toast state
  const [isChatOpen, setIsChatOpen] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const [chatMessages, setChatMessages] = useState([]);
  const [chatInput, setChatInput] = useState("");
  const [toastMessage, setToastMessage] = useState("");

  const localVideoRef = useRef(null);
  const remoteVideoRef = useRef(null);
  const screenTrackRef = useRef(null);
  const chatBottomRef = useRef(null);

  // Refs for stable access across async callbacks and StrictMode cycles
  const myStreamRef = useRef(null);
  const remoteSocketIdRef = useRef(null);
  const activeRemotePeerRef = useRef(null);
  const remoteStreamRef = useRef(null);
  const makingOfferRef = useRef(false);
  const makingOfferPromiseRef = useRef(null);
  const ignoreOfferRef = useRef(false);
  const needsNegotiationRef = useRef(false);
  const hasSentInitialOfferRef = useRef(false);
  const connectedToastShownRef = useRef(false);
  const signalingChainRef = useRef(Promise.resolve());
  const joinedRoomKeyRef = useRef(null);
  const hasLeftRoomRef = useRef(false);
  const toastTimerRef = useRef(null);
  const isMicOnRef = useRef(true);
  const isCameraOnRef = useRef(true);
  const isChatOpenRef = useRef(false);

  useEffect(() => {
    isChatOpenRef.current = isChatOpen;
    if (isChatOpen) {
      setUnreadCount(0);
    }
  }, [isChatOpen]);

  useEffect(() => {
    myStreamRef.current = myStream;
  }, [myStream]);

  useEffect(() => {
    remoteSocketIdRef.current = remoteSocketId;
  }, [remoteSocketId]);

  useEffect(() => {
    isMicOnRef.current = isMicOn;
  }, [isMicOn]);

  useEffect(() => {
    isCameraOnRef.current = isCameraOn;
  }, [isCameraOn]);

  const showToast = useCallback((msg) => {
    setToastMessage(msg);
    if (toastTimerRef.current) {
      clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = setTimeout(() => setToastMessage(""), 3500);
  }, []);

  // 1. Acquire media stream on mount (with StrictMode cancellation & device fallbacks)
  useEffect(() => {
    let cancelled = false;
    let activeStream = null;

    async function getMedia() {
      let stream = null;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: true,
          video: true,
        });
      } catch (err) {
        console.warn("Audio+Video getUserMedia failed, trying audio-only:", err);
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            audio: true,
            video: false,
          });
          if (!cancelled) {
            setIsCameraOn(false);
            isCameraOnRef.current = false;
            showToast("Camera unavailable — joined with microphone only.");
          }
        } catch (audioErr) {
          console.warn("Audio-only getUserMedia failed, trying video-only:", audioErr);
          try {
            stream = await navigator.mediaDevices.getUserMedia({
              audio: false,
              video: true,
            });
            if (!cancelled) {
              setIsMicOn(false);
              isMicOnRef.current = false;
              showToast("Microphone unavailable — joined with camera only.");
            }
          } catch (videoErr) {
            console.error("Failed to access camera/mic:", videoErr);
            if (!cancelled) {
              setIsMicOn(false);
              setIsCameraOn(false);
              isMicOnRef.current = false;
              isCameraOnRef.current = false;
              showToast("Camera/Mic access denied or unavailable.");
            }
          }
        }
      }

      if (cancelled) {
        if (stream) {
          stream.getTracks().forEach((track) => track.stop());
        }
        return;
      }

      if (stream) {
        activeStream = stream;
        myStreamRef.current = stream;
        setMyStream(stream);
      }
    }

    getMedia();

    return () => {
      cancelled = true;
      if (activeStream) {
        activeStream.getTracks().forEach((track) => track.stop());
      }
    };
  }, [showToast]);

  // Update local video element when stream or visibility changes
  useEffect(() => {
    const videoEl = localVideoRef.current;
    if (!videoEl || !myStream || isScreenSharing) return;
    if (videoEl.srcObject !== myStream) {
      videoEl.srcObject = myStream;
    }
    videoEl.play().catch(() => {});
  }, [myStream, isCameraOn, isScreenSharing]);

  // Update remote video element when remote stream, tracks, or visibility change
  useEffect(() => {
    const videoEl = remoteVideoRef.current;
    if (!videoEl || !remoteStream) return;
    if (videoEl.srcObject !== remoteStream) {
      videoEl.srcObject = remoteStream;
    }
    videoEl.play().catch((err) => {
      if (err && err.name === "NotAllowedError") {
        // Fallback to muted playback so video still renders immediately if autoplay with audio was blocked
        videoEl.muted = true;
        videoEl.play().catch(() => {});
        setIsRemoteAudioBlocked(true);
      } else {
        console.log("Remote video play trigger:", err);
      }
    });
  }, [remoteStream, remoteStreamVersion, remoteSocketId, remoteCameraOn]);

  // Scroll chat drawer to bottom on new message
  useEffect(() => {
    if (chatBottomRef.current) {
      chatBottomRef.current.scrollIntoView({ behavior: "smooth" });
    }
  }, [chatMessages, isChatOpen]);

  const enqueueSignaling = useCallback((task) => {
    signalingChainRef.current = signalingChainRef.current
      .then(task)
      .catch((err) => {
        console.error("Signaling task error:", err);
      });
    return signalingChainRef.current;
  }, []);

  const syncLocalTracksToPeer = useCallback((stream, pc) => {
    if (!stream || !pc || pc.signalingState === "closed") return;
    const senderTrackIds = new Set(
      pc
        .getSenders()
        .map((sender) => sender.track?.id)
        .filter(Boolean)
    );

    stream.getTracks().forEach((track) => {
      // Keep active screen share track on the video sender instead of adding camera track alongside it
      if (track.kind === "video" && screenTrackRef.current) return;
      if (!senderTrackIds.has(track.id)) {
        pc.addTrack(track, stream);
      }
    });
  }, []);

  // 2. Perfect Negotiation Offer Sender
  const negotiateWithPeer = useCallback(
    async (targetId, pc) => {
      if (!targetId || !pc || !socket || pc.signalingState === "closed") return;
      if (makingOfferRef.current || pc.signalingState !== "stable") {
        needsNegotiationRef.current = true;
        return;
      }

      const runOffer = async () => {
        makingOfferRef.current = true;
        needsNegotiationRef.current = false;
        try {
          if (pc.signalingState !== "stable" || activeRemotePeerRef.current !== targetId) {
            needsNegotiationRef.current = true;
            return;
          }
          const offer = await peer.getOffer();
          if (!offer || activeRemotePeerRef.current !== targetId) return;

          if (!hasSentInitialOfferRef.current) {
            hasSentInitialOfferRef.current = true;
            socket.emit("user:call", { to: targetId, offer });
            showToast("Connecting video call...");
          } else {
            socket.emit("peer:nego:needed", { to: targetId, offer });
          }
        } catch (err) {
          console.error("Error initiating offer:", err);
        } finally {
          makingOfferRef.current = false;
        }
      };

      const promise = runOffer();
      makingOfferPromiseRef.current = promise;
      try {
        await promise;
      } finally {
        if (makingOfferPromiseRef.current === promise) {
          makingOfferPromiseRef.current = null;
        }
      }
    },
    [socket, showToast]
  );

  // Create or reuse a single RTCPeerConnection for the current remote peer
  const ensurePeerForRemote = useCallback(
    (remoteId, email) => {
      if (!remoteId) return null;

      setRemoteSocketId(remoteId);
      remoteSocketIdRef.current = remoteId;
      if (email) {
        setRemoteEmail(email);
      }

      if (
        activeRemotePeerRef.current === remoteId &&
        peer.peer &&
        peer.peer.signalingState !== "closed"
      ) {
        return peer.peer;
      }

      activeRemotePeerRef.current = remoteId;
      makingOfferRef.current = false;
      makingOfferPromiseRef.current = null;
      ignoreOfferRef.current = false;
      needsNegotiationRef.current = false;
      hasSentInitialOfferRef.current = false;
      connectedToastShownRef.current = false;

      const newRemoteStream = new MediaStream();
      remoteStreamRef.current = newRemoteStream;
      setRemoteStream(null);
      setRemoteStreamVersion(0);
      setRemoteMicOn(true);
      setRemoteCameraOn(true);
      setIsRemoteAudioBlocked(false);

      const pc = peer.initPeer(remoteId);

      pc.onicecandidate = (event) => {
        if (event.candidate && socket && activeRemotePeerRef.current === remoteId) {
          socket.emit("peer:ice-candidate", { to: remoteId, candidate: event.candidate });
        }
      };

      pc.ontrack = (ev) => {
        if (activeRemotePeerRef.current !== remoteId) return;
        const stream = remoteStreamRef.current || new MediaStream();

        const incomingTracks =
          ev.streams && ev.streams[0]
            ? ev.streams[0].getTracks()
            : ev.track
              ? [ev.track]
              : [];

        let added = false;
        incomingTracks.forEach((track) => {
          if (!stream.getTracks().some((t) => t.id === track.id)) {
            stream.addTrack(track);
            added = true;
          }
        });

        if (ev.track && !stream.getTracks().some((t) => t.id === ev.track.id)) {
          stream.addTrack(ev.track);
          added = true;
        }

        remoteStreamRef.current = stream;
        if (added) {
          // Wrap in a fresh MediaStream instance when new tracks arrive so <video>.srcObject rebinds cleanly across all browsers
          setRemoteStream(new MediaStream(stream.getTracks()));
          setRemoteStreamVersion((v) => v + 1);
        }

        if (ev.track) {
          ev.track.onunmute = () => {
            if (activeRemotePeerRef.current !== remoteId) return;
            setRemoteStreamVersion((v) => v + 1);
          };
        }
      };

      pc.onnegotiationneeded = () => {
        if (activeRemotePeerRef.current !== remoteId) return;
        negotiateWithPeer(remoteId, pc);
      };

      pc.oniceconnectionstatechange = () => {
        if (activeRemotePeerRef.current !== remoteId) return;
        if (
          (pc.iceConnectionState === "connected" || pc.iceConnectionState === "completed") &&
          !connectedToastShownRef.current
        ) {
          connectedToastShownRef.current = true;
          showToast("Call connected!");
        } else if (pc.iceConnectionState === "failed" && typeof pc.restartIce === "function") {
          pc.restartIce();
        }
      };

      pc.onconnectionstatechange = () => {
        if (activeRemotePeerRef.current !== remoteId) return;
        if (pc.connectionState === "connected" && !connectedToastShownRef.current) {
          connectedToastShownRef.current = true;
          showToast("Call connected!");
        }
      };

      if (myStreamRef.current) {
        syncLocalTracksToPeer(myStreamRef.current, pc);
      }

      if (socket) {
        socket.emit("media:toggle", { to: remoteId, type: "audio", enabled: isMicOnRef.current });
        socket.emit("media:toggle", { to: remoteId, type: "video", enabled: isCameraOnRef.current });
      }

      return pc;
    },
    [socket, negotiateWithPeer, syncLocalTracksToPeer, showToast]
  );

  // Attach local tracks once myStream resolves after peer connection was already created
  useEffect(() => {
    if (
      myStream &&
      remoteSocketId &&
      activeRemotePeerRef.current === remoteSocketId &&
      peer.peer
    ) {
      syncLocalTracksToPeer(myStream, peer.peer);
      if (socket) {
        socket.emit("media:toggle", {
          to: remoteSocketId,
          type: "audio",
          enabled: isMicOnRef.current,
        });
        socket.emit("media:toggle", {
          to: remoteSocketId,
          type: "video",
          enabled: isCameraOnRef.current,
        });
      }
    }
  }, [myStream, remoteSocketId, socket, syncLocalTracksToPeer]);

  // 3. Remote User Joined
  const handleUserJoined = useCallback(
    ({ email, id }) => {
      if (!id) return;
      const isNewPeer = activeRemotePeerRef.current !== id;
      ensurePeerForRemote(id, email);
      if (isNewPeer) {
        showToast(`${email || "A peer"} joined the room!`);
      }
    },
    [ensurePeerForRemote, showToast]
  );

  // 4. Unified Glare-Free Offer Handler (initial call & renegotiations)
  const handleIncomingOffer = useCallback(
    ({ from, email, offer }, replyEvent) => {
      if (!from || !offer) return;
      const pc = ensurePeerForRemote(from, email);
      if (!pc) return;

      const isPolite = (socket?.id || "") < from;

      enqueueSignaling(async () => {
        if (activeRemotePeerRef.current !== from || pc.signalingState === "closed") return;

        if (makingOfferPromiseRef.current) {
          await makingOfferPromiseRef.current;
        }

        const offerCollision = makingOfferRef.current || pc.signalingState !== "stable";
        ignoreOfferRef.current = !isPolite && offerCollision;

        if (ignoreOfferRef.current) {
          return;
        }

        try {
          const ans = await peer.getAnswer(offer);
          if (ans && socket && activeRemotePeerRef.current === from) {
            socket.emit(replyEvent, { to: from, ans });
          }
        } catch (err) {
          console.error("Error answering incoming offer:", err);
        }

        if (needsNegotiationRef.current && pc.signalingState === "stable") {
          await negotiateWithPeer(from, pc);
        }
      });
    },
    [socket, ensurePeerForRemote, enqueueSignaling, negotiateWithPeer]
  );

  // 5. Unified Answer Handler (call:accepted & peer:nego:final)
  const handleIncomingAnswer = useCallback(
    ({ from, ans }) => {
      if (!from || !ans) return;
      enqueueSignaling(async () => {
        const pc = peer.peer;
        if (!pc || activeRemotePeerRef.current !== from || pc.signalingState === "closed") return;

        if (makingOfferPromiseRef.current) {
          await makingOfferPromiseRef.current;
        }

        try {
          await peer.setRemoteAnswer(ans);
        } catch (err) {
          console.error("Error setting remote answer:", err);
        }

        if (needsNegotiationRef.current && pc.signalingState === "stable") {
          await negotiateWithPeer(from, pc);
        }
      });
    },
    [enqueueSignaling, negotiateWithPeer]
  );

  const handleIncommingCall = useCallback(
    (payload) => handleIncomingOffer(payload, "call:accepted"),
    [handleIncomingOffer]
  );

  const handleCallAccepted = useCallback(
    (payload) => handleIncomingAnswer(payload),
    [handleIncomingAnswer]
  );

  // 6. ICE Candidate Received (queues safely before offer arrives)
  const handleRemoteIceCandidate = useCallback(
    async ({ from, candidate }) => {
      if (!candidate) return;
      if (from) {
        ensurePeerForRemote(from);
      }
      await peer.addIceCandidate(candidate, ignoreOfferRef.current);
    },
    [ensurePeerForRemote]
  );

  const handleNegoNeedIncomming = useCallback(
    (payload) => handleIncomingOffer(payload, "peer:nego:done"),
    [handleIncomingOffer]
  );

  const handleNegoNeedFinal = useCallback(
    (payload) => handleIncomingAnswer(payload),
    [handleIncomingAnswer]
  );

  // 8. Media Status Sync (Remote Mic/Camera updates)
  const handleMediaToggle = useCallback(({ type, enabled }) => {
    if (type === "audio") setRemoteMicOn(enabled);
    if (type === "video") setRemoteCameraOn(enabled);
  }, []);

  // 9. Chat Message Received
  const handleChatMessage = useCallback(
    (data) => {
      setChatMessages((prev) => [...prev, data]);
      const isMine = data?.senderId ? data.senderId === socket?.id : false;
      if (!isChatOpenRef.current && !isMine) {
        setUnreadCount((count) => count + 1);
      }
    },
    [socket]
  );

  // 10. User Left
  const handleUserLeft = useCallback(
    ({ id, email }) => {
      if (activeRemotePeerRef.current && id && activeRemotePeerRef.current !== id) {
        return;
      }
      activeRemotePeerRef.current = null;
      makingOfferRef.current = false;
      makingOfferPromiseRef.current = null;
      ignoreOfferRef.current = false;
      needsNegotiationRef.current = false;
      hasSentInitialOfferRef.current = false;
      connectedToastShownRef.current = false;
      remoteStreamRef.current = null;
      remoteSocketIdRef.current = null;

      setRemoteSocketId(null);
      setRemoteStream(null);
      setRemoteStreamVersion(0);
      setRemoteEmail("");
      setRemoteMicOn(true);
      setRemoteCameraOn(true);
      setIsRemoteAudioBlocked(false);
      peer.closePeer();
      showToast(`${email || "Peer"} left the meeting.`);
    },
    [showToast]
  );

  // 11. Existing Room Users Sync (from room:join or room:users)
  const handleRoomUsers = useCallback(
    ({ existingUsers }) => {
      if (existingUsers && existingUsers.length > 0) {
        const firstUser = existingUsers[0];
        ensurePeerForRemote(firstUser.id, firstUser.email);
      }
    },
    [ensurePeerForRemote]
  );

  // Emit room:leave only on genuine unmount (not React 18 StrictMode simulated unmount)
  useEffect(() => {
    hasLeftRoomRef.current = false;
    if (pendingUnmountTimer) {
      clearTimeout(pendingUnmountTimer);
      pendingUnmountTimer = null;
    }
    const sessionId = ++activeRoomSessionId;

    return () => {
      if (toastTimerRef.current) {
        clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
      }
      if (hasLeftRoomRef.current) return;

      pendingUnmountTimer = setTimeout(() => {
        pendingUnmountTimer = null;
        if (activeRoomSessionId !== sessionId) return;
        joinedRoomKeyRef.current = null;
        activeRemotePeerRef.current = null;
        if (screenTrackRef.current) {
          screenTrackRef.current.stop();
          screenTrackRef.current = null;
        }
        if (!hasLeftRoomRef.current && socket?.connected) {
          hasLeftRoomRef.current = true;
          socket.emit("room:leave");
        }
        peer.closePeer();
      }, 50);
    };
  }, [socket]);

  // Setup Socket listeners and join room cleanly once mounted
  useEffect(() => {
    if (!socket) return;

    const joinRoomNow = () => {
      if (!roomId || !socket.connected) return;
      const joinKey = `${socket.id}:${roomId}`;
      if (joinedRoomKeyRef.current === joinKey) return;
      joinedRoomKeyRef.current = joinKey;
      socket.emit("room:join", { email: userEmail, room: roomId });
    };

    const handleDisconnect = () => {
      joinedRoomKeyRef.current = null;
      activeRemotePeerRef.current = null;
      makingOfferRef.current = false;
      makingOfferPromiseRef.current = null;
      ignoreOfferRef.current = false;
      needsNegotiationRef.current = false;
      hasSentInitialOfferRef.current = false;
      connectedToastShownRef.current = false;
      remoteStreamRef.current = null;
      remoteSocketIdRef.current = null;
      setRemoteSocketId(null);
      setRemoteStream(null);
      setRemoteStreamVersion(0);
      peer.closePeer();
    };

    socket.on("connect", joinRoomNow);
    socket.on("disconnect", handleDisconnect);
    socket.on("room:join", handleRoomUsers);
    socket.on("user:joined", handleUserJoined);
    socket.on("incomming:call", handleIncommingCall);
    socket.on("call:accepted", handleCallAccepted);
    socket.on("peer:ice-candidate", handleRemoteIceCandidate);
    socket.on("peer:nego:needed", handleNegoNeedIncomming);
    socket.on("peer:nego:final", handleNegoNeedFinal);
    socket.on("media:toggle", handleMediaToggle);
    socket.on("chat:message", handleChatMessage);
    socket.on("user:left", handleUserLeft);
    socket.on("room:users", handleRoomUsers);

    if (socket.connected) {
      joinRoomNow();
    }

    return () => {
      socket.off("connect", joinRoomNow);
      socket.off("disconnect", handleDisconnect);
      socket.off("room:join", handleRoomUsers);
      socket.off("user:joined", handleUserJoined);
      socket.off("incomming:call", handleIncommingCall);
      socket.off("call:accepted", handleCallAccepted);
      socket.off("peer:ice-candidate", handleRemoteIceCandidate);
      socket.off("peer:nego:needed", handleNegoNeedIncomming);
      socket.off("peer:nego:final", handleNegoNeedFinal);
      socket.off("media:toggle", handleMediaToggle);
      socket.off("chat:message", handleChatMessage);
      socket.off("user:left", handleUserLeft);
      socket.off("room:users", handleRoomUsers);
    };
  }, [
    socket,
    roomId,
    userEmail,
    handleUserJoined,
    handleIncommingCall,
    handleCallAccepted,
    handleRemoteIceCandidate,
    handleNegoNeedIncomming,
    handleNegoNeedFinal,
    handleMediaToggle,
    handleChatMessage,
    handleUserLeft,
    handleRoomUsers,
  ]);

  // Media Controls Actions
  const toggleMic = () => {
    const audioTrack = myStreamRef.current?.getAudioTracks()[0];
    if (!audioTrack) {
      showToast("No microphone track available.");
      return;
    }
    const nextMicState = !isMicOn;
    audioTrack.enabled = nextMicState;
    isMicOnRef.current = nextMicState;
    setIsMicOn(nextMicState);
    if (remoteSocketId && socket) {
      socket.emit("media:toggle", { to: remoteSocketId, type: "audio", enabled: nextMicState });
    }
  };

  const toggleCamera = () => {
    const videoTrack = myStreamRef.current?.getVideoTracks()[0];
    if (!videoTrack) {
      showToast("No camera track available.");
      return;
    }
    const nextCameraState = !isCameraOn;
    videoTrack.enabled = nextCameraState;
    isCameraOnRef.current = nextCameraState;
    setIsCameraOn(nextCameraState);
    if (remoteSocketId && socket) {
      socket.emit("media:toggle", { to: remoteSocketId, type: "video", enabled: nextCameraState });
    }
  };

  const stopScreenShare = useCallback(async () => {
    if (screenTrackRef.current) {
      screenTrackRef.current.onended = null;
      screenTrackRef.current.stop();
      screenTrackRef.current = null;
    }

    const currentStream = myStreamRef.current;
    const originalVideoTrack = currentStream?.getVideoTracks()[0] || null;
    if (peer.peer && peer.peer.signalingState !== "closed") {
      const sender = peer.peer.getSenders().find((s) => s.track && s.track.kind === "video");
      if (sender) {
        if (originalVideoTrack) {
          await sender.replaceTrack(originalVideoTrack);
        } else {
          peer.peer.removeTrack(sender);
        }
      }
    }

    if (localVideoRef.current && currentStream) {
      localVideoRef.current.srcObject = currentStream;
    }

    setIsScreenSharing(false);
    showToast("Screen sharing stopped.");
  }, [showToast]);

  const toggleScreenShare = async () => {
    if (!peer.peer) {
      showToast("Wait for someone to join before sharing your screen.");
      return;
    }

    if (!isScreenSharing) {
      try {
        const screenStream = await navigator.mediaDevices.getDisplayMedia({ video: true });
        const screenTrack = screenStream.getVideoTracks()[0];
        if (!screenTrack) return;

        screenTrackRef.current = screenTrack;

        const sender = peer.peer.getSenders().find((s) => s.track && s.track.kind === "video");
        if (sender) {
          await sender.replaceTrack(screenTrack);
        } else {
          peer.peer.addTrack(screenTrack, screenStream);
        }

        if (localVideoRef.current) {
          localVideoRef.current.srcObject = screenStream;
          localVideoRef.current.play().catch(() => {});
        }

        screenTrack.onended = () => {
          stopScreenShare();
        };

        setIsScreenSharing(true);
        showToast("Screen sharing started.");
      } catch (err) {
        console.error("Screen share error:", err);
      }
    } else {
      await stopScreenShare();
    }
  };

  const enableRemoteAudio = () => {
    if (remoteVideoRef.current) {
      remoteVideoRef.current.muted = false;
      remoteVideoRef.current.play().catch(() => {});
    }
    setIsRemoteAudioBlocked(false);
  };

  const sendChatMessage = (e) => {
    e.preventDefault();
    if (!chatInput.trim() || !socket) return;
    socket.emit("chat:message", { room: roomId, message: chatInput.trim() });
    setChatInput("");
  };

  const copyRoomLink = () => {
    const link = `${window.location.origin}/room/${roomId}`;
    navigator.clipboard.writeText(link);
    showToast("Room invite link copied!");
  };

  const leaveRoom = () => {
    if (pendingUnmountTimer) {
      clearTimeout(pendingUnmountTimer);
      pendingUnmountTimer = null;
    }
    if (toastTimerRef.current) {
      clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    hasLeftRoomRef.current = true;
    activeRoomSessionId += 1;
    joinedRoomKeyRef.current = null;
    activeRemotePeerRef.current = null;
    remoteStreamRef.current = null;

    if (screenTrackRef.current) {
      screenTrackRef.current.onended = null;
      screenTrackRef.current.stop();
      screenTrackRef.current = null;
    }
    if (myStreamRef.current) {
      myStreamRef.current.getTracks().forEach((t) => t.stop());
      myStreamRef.current = null;
    }
    if (socket) {
      socket.emit("room:leave");
    }
    peer.closePeer();
    navigate("/");
  };

  const hasLocalVideo = isScreenSharing || (isCameraOn && Boolean(myStream?.getVideoTracks().length));
  const hasRemoteVideo = Boolean(
    remoteCameraOn && remoteStream && remoteStream.getVideoTracks().length > 0
  );

  return (
    <div className="ZeesuMeet-room-wrapper">
      {/* Toast Notification */}
      {toastMessage && <div className="toast-notice">{toastMessage}</div>}

      {/* Top ZeesuMeet Room Navbar */}
      <header className="bc-room-navbar">
        <div className="bc-room-brand" onClick={leaveRoom}>
          <ZeesuMeetLogo size={18} />
          <span>
            Zeesu<span style={{ color: "var(--primary-purple-hover)" }}>Meet</span>
          </span>
        </div>

        <div className="bc-room-pill-info">
          <span>
            Room: <strong>{roomId}</strong>
          </span>
          <ShieldCheckIcon size={14} style={{ color: "#10b981" }} />
          <button className="bc-copy-link-btn" onClick={copyRoomLink}>
            <CopyIcon size={12} /> Copy Link
          </button>
        </div>

        <div className="bc-room-right-actions">
          <div className="bc-user-count-badge">
            <UsersIcon size={14} /> {remoteSocketId ? "2 In Call" : "1 In Call"}
          </div>
          <button className="bc-leave-room-btn" onClick={leaveRoom}>
            <PhoneOffIcon size={14} /> Leave
          </button>
        </div>
      </header>

      {/* Main Video Call Area */}
      <main className="bc-room-main">
        <div className="bc-room-video-container">
          {/* Local User Video Tile */}
          <div className="bc-room-video-card active-stream">
            {(myStream || isScreenSharing) && (
              <video
                ref={localVideoRef}
                autoPlay
                playsInline
                muted
                className={`bc-room-video-element ${isScreenSharing ? "" : "mirrored"}`}
                style={
                  hasLocalVideo
                    ? undefined
                    : { position: "absolute", width: 0, height: 0, opacity: 0, pointerEvents: "none" }
                }
              />
            )}
            {!hasLocalVideo && (
              <div className="bc-avatar-fallback">{userEmail[0]?.toUpperCase() || "U"}</div>
            )}

            <div className="bc-room-overlay-bottom">
              <span>{userEmail} (You)</span>
              {isScreenSharing && (
                <span className="badge badge-warning" style={{ fontSize: "0.65rem" }}>
                  Sharing Screen
                </span>
              )}
            </div>

            <div className="bc-room-overlay-top-right">
              <div className={`bc-room-mic-status ${!isMicOn ? "muted" : ""}`}>
                {isMicOn ? <MicIcon size={14} /> : <MicOffIcon size={14} />}
              </div>
            </div>
          </div>

          {/* Remote Peer Video Tile */}
          {remoteSocketId ? (
            <div className="bc-room-video-card active-stream">
              {remoteStream && (
                <video
                  ref={remoteVideoRef}
                  autoPlay
                  playsInline
                  className="bc-room-video-element"
                  style={
                    hasRemoteVideo
                      ? undefined
                      : { position: "absolute", width: 0, height: 0, opacity: 0, pointerEvents: "none" }
                  }
                />
              )}
              {!hasRemoteVideo && (
                <div className="bc-avatar-fallback">{remoteEmail[0]?.toUpperCase() || "P"}</div>
              )}

              {isRemoteAudioBlocked && (
                <button
                  type="button"
                  onClick={enableRemoteAudio}
                  style={{
                    position: "absolute",
                    top: 12,
                    left: 12,
                    zIndex: 5,
                    background: "rgba(106, 85, 234, 0.92)",
                    color: "#fff",
                    border: "none",
                    borderRadius: "8px",
                    padding: "6px 12px",
                    fontSize: "0.78rem",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  Tap to enable sound
                </button>
              )}

              <div className="bc-room-overlay-bottom">
                <span>{remoteEmail || "Remote Peer"}</span>
              </div>

              <div className="bc-room-overlay-top-right">
                <div className={`bc-room-mic-status ${!remoteMicOn ? "muted" : ""}`}>
                  {remoteMicOn ? <MicIcon size={14} /> : <MicOffIcon size={14} />}
                </div>
              </div>
            </div>
          ) : (
            <div className="bc-room-video-card">
              <div className="bc-waiting-card">
                <UsersIcon size={44} style={{ marginBottom: "0.75rem", opacity: 0.5, color: "#6a55ea" }} />
                <h3>Waiting for others to join...</h3>
                <p>
                  Share the room code <strong>{roomId}</strong> to start collaborating.
                </p>
                <button
                  className="bc-copy-link-btn"
                  style={{ margin: "0 auto", padding: "6px 14px" }}
                  onClick={copyRoomLink}
                >
                  <CopyIcon size={14} /> Copy Invite Link
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Side Chat Drawer */}
        {isChatOpen && (
          <aside className="bc-room-chat-drawer">
            <div className="bc-chat-header">
              <span>In-Meeting Chat</span>
              <button
                className="bc-top-icon-btn"
                style={{ width: 28, height: 28 }}
                onClick={() => setIsChatOpen(false)}
              >
                <CloseIcon size={14} />
              </button>
            </div>

            <div className="bc-chat-messages">
              {chatMessages.length === 0 ? (
                <div
                  style={{
                    textAlign: "center",
                    color: "rgba(255, 255, 255, 0.4)",
                    marginTop: "auto",
                    marginBottom: "auto",
                    fontSize: "0.85rem",
                  }}
                >
                  No messages yet. Say hello!
                </div>
              ) : (
                chatMessages.map((msg) => {
                  const isMine = msg.senderId ? msg.senderId === socket?.id : msg.sender === userEmail;
                  return (
                    <div key={msg.id} className={`bc-chat-bubble ${isMine ? "mine" : "other"}`}>
                      {!isMine && <div className="bc-chat-sender">{msg.sender}</div>}
                      <div>{msg.message}</div>
                      <div className="bc-chat-time">{msg.time}</div>
                    </div>
                  );
                })
              )}
              <div ref={chatBottomRef} />
            </div>

            <form onSubmit={sendChatMessage} className="bc-chat-input-box">
              <input
                type="text"
                className="bc-chat-input"
                placeholder="Type a message..."
                value={chatInput}
                onChange={(e) => setChatInput(e.target.value)}
              />
              <button type="submit" className="bc-chat-send-btn">
                <SendIcon size={15} />
              </button>
            </form>
          </aside>
        )}
      </main>

      {/* Floating Bottom Control Toolbar */}
      <footer className="bc-room-toolbar">
        <button
          className={`bc-room-ctrl-btn ${!isMicOn ? "off" : "active"}`}
          onClick={toggleMic}
          title={isMicOn ? "Mute Microphone" : "Unmute Microphone"}
        >
          {isMicOn ? <MicIcon size={20} /> : <MicOffIcon size={20} />}
        </button>

        <button
          className={`bc-room-ctrl-btn ${!isCameraOn ? "off" : "active"}`}
          onClick={toggleCamera}
          title={isCameraOn ? "Turn Camera Off" : "Turn Camera On"}
        >
          {isCameraOn ? <VideoIcon size={20} /> : <VideoOffIcon size={20} />}
        </button>

        <button
          className={`bc-room-ctrl-btn ${isScreenSharing ? "active" : ""}`}
          onClick={toggleScreenShare}
          title={isScreenSharing ? "Stop Screen Share" : "Share Screen"}
        >
          <ScreenShareIcon size={20} />
        </button>

        <button
          className={`bc-room-ctrl-btn ${isChatOpen ? "active" : ""}`}
          onClick={() => setIsChatOpen(!isChatOpen)}
          title="Toggle In-Meeting Chat"
        >
          <ChatIcon size={20} />
          {!isChatOpen && unreadCount > 0 && (
            <span className="bc-chat-unread-badge" aria-label={`${unreadCount} unread messages`}>
              {unreadCount > 99 ? "99+" : unreadCount}
            </span>
          )}
        </button>

        <button className="bc-room-ctrl-btn end-call" onClick={leaveRoom} title="Leave Meeting">
          <PhoneOffIcon size={20} />
        </button>
      </footer>
    </div>
  );
};

export default RoomPage;
