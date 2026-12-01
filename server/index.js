const http = require("http");
const { Server } = require("socket.io");

const allowedOrigins = new Set([
  "https://zeesu-meet.vercel.app",
  "http://localhost:3000",
  "http://127.0.0.1:3000",
]);

if (process.env.CLIENT_URL && process.env.CLIENT_URL !== "*") {
  process.env.CLIENT_URL.split(",")
    .map((u) => u.trim().replace(/\/+$/, ""))
    .filter(Boolean)
    .forEach((u) => allowedOrigins.add(u));
}

const isOriginAllowed = (origin) => {
  if (!origin) return true;
  const normalized = origin.replace(/\/+$/, "");
  return (
    process.env.CLIENT_URL === "*" ||
    !process.env.CLIENT_URL ||
    allowedOrigins.has(normalized) ||
    /^https:\/\/[a-z0-9-]+-zeesu\.vercel\.app$/i.test(normalized)
  );
};

const server = http.createServer((req, res) => {
  const reqOrigin = req.headers.origin;
  const allowOrigin = reqOrigin && isOriginAllowed(reqOrigin) ? reqOrigin : "https://zeesu-meet.vercel.app";
  res.writeHead(200, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Credentials": "true",
  });
  res.end(JSON.stringify({ status: "ok", service: "Zeesu-Meet Server", time: new Date() }));
});

const io = new Server(server, {
  cors: {
    origin: (origin, callback) => {
      if (isOriginAllowed(origin)) {
        callback(null, true);
      } else {
        callback(new Error(`Origin ${origin} not allowed by CORS`));
      }
    },
    methods: ["GET", "POST"],
    credentials: true,
  },
});

const PORT = process.env.PORT || 8000;
server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});

const socketToUserMap = new Map(); // socket.id -> { email, room }
const roomToSocketsMap = new Map(); // room -> Set(socket.id)

io.on("connection", (socket) => {
  console.log(`Socket Connected: ${socket.id}`);

  const handleUserLeave = () => {
    const user = socketToUserMap.get(socket.id);
    if (!user) return;
    const { room, email } = user;

    socketToUserMap.delete(socket.id);
    if (roomToSocketsMap.has(room)) {
      roomToSocketsMap.get(room).delete(socket.id);
      if (roomToSocketsMap.get(room).size === 0) {
        roomToSocketsMap.delete(room);
      }
    }

    socket.leave(room);
    io.to(room).emit("user:left", { id: socket.id, email });
    console.log(`User ${email} (${socket.id}) left room ${room}`);
  };

  socket.on("room:join", (data) => {
    const { email, room } = data || {};
    if (!room) return;

    const existingMembership = socketToUserMap.get(socket.id);
    if (existingMembership && existingMembership.room !== room) {
      handleUserLeave();
    }

    const alreadyInRoom = existingMembership && existingMembership.room === room;
    socketToUserMap.set(socket.id, { email, room });

    if (!roomToSocketsMap.has(room)) {
      roomToSocketsMap.set(room, new Set());
    }
    roomToSocketsMap.get(room).add(socket.id);

    socket.join(room);

    if (!alreadyInRoom) {
      // Notify existing room members that a new user joined
      socket.broadcast.to(room).emit("user:joined", { email, id: socket.id });
    }

    // Confirm room join to the requester with existing members if needed
    const existingUsersInRoom = Array.from(roomToSocketsMap.get(room))
      .filter((id) => id !== socket.id)
      .map((id) => ({ id, email: socketToUserMap.get(id)?.email }));

    io.to(socket.id).emit("room:join", { ...data, existingUsers: existingUsersInRoom });
  });

  socket.on("room:get-users", ({ room } = {}) => {
    if (!room || !roomToSocketsMap.has(room)) return;
    const existingUsersInRoom = Array.from(roomToSocketsMap.get(room))
      .filter((id) => id !== socket.id)
      .map((id) => ({ id, email: socketToUserMap.get(id)?.email }));

    socket.emit("room:users", { existingUsers: existingUsersInRoom });
  });

  // WebRTC Signaling Calls
  socket.on("user:call", ({ to, offer } = {}) => {
    if (!to || !offer) return;
    const user = socketToUserMap.get(socket.id);
    io.to(to).emit("incomming:call", { from: socket.id, email: user?.email, offer });
  });

  socket.on("call:accepted", ({ to, ans } = {}) => {
    if (!to || !ans) return;
    io.to(to).emit("call:accepted", { from: socket.id, ans });
  });

  socket.on("peer:ice-candidate", ({ to, candidate } = {}) => {
    if (!to || !candidate) return;
    io.to(to).emit("peer:ice-candidate", { from: socket.id, candidate });
  });

  socket.on("peer:nego:needed", ({ to, offer } = {}) => {
    if (!to || !offer) return;
    io.to(to).emit("peer:nego:needed", { from: socket.id, offer });
  });

  socket.on("peer:nego:done", ({ to, ans } = {}) => {
    if (!to || !ans) return;
    io.to(to).emit("peer:nego:final", { from: socket.id, ans });
  });

  // Media Track Status Sync (Mic Mute / Camera Off)
  socket.on("media:toggle", ({ to, type, enabled } = {}) => {
    if (!to) return;
    io.to(to).emit("media:toggle", { from: socket.id, type, enabled });
  });

  // Chat Messages
  socket.on("chat:message", ({ room, message } = {}) => {
    const user = socketToUserMap.get(socket.id);
    const targetRoom = room || user?.room;
    if (!targetRoom || !message) return;
    const payload = {
      id: Date.now() + "-" + Math.random().toString(36).substring(2, 7),
      sender: user?.email || "Anonymous",
      senderId: socket.id,
      message,
      time: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
    };
    io.to(targetRoom).emit("chat:message", payload);
  });

  socket.on("room:leave", handleUserLeave);
  socket.on("disconnect", handleUserLeave);
});

