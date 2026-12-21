// One document and one private port per screenshot. Never retain a live stream between requests.
const port = chrome.runtime.connect({ name: "screenshot" });
let stream;
let canceled = false;
function stopTracks() {
  for (const track of stream?.getTracks() ?? []) track.stop();
  stream = undefined;
}
function cancel() {
  canceled = true;
  stopTracks();
}
port.onDisconnect.addListener(cancel);
window.addEventListener("pagehide", cancel);

async function grab({ streamId, width, height }) {
  let frame;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      // Both ID constraints select the exact device in Chromium. chromeMediaSourceId
      // additionally requests an immediate focus switch on recent versions.
      video: {
        mandatory: {
          chromeMediaSource: "tab",
          sourceId: streamId,
          // A static background page may otherwise never deliver another frame.
          minFrameRate: 10,
          maxWidth: width,
          maxHeight: height,
        },
      },
    });
    if (canceled) return;
    const source = new MediaStreamTrackProcessor({ track: stream.getVideoTracks()[0] });
    frame = (await source.readable.getReader().read()).value;
  } finally {
    stopTracks();
  }
  try {
    if (canceled || !frame) return;
    const canvas = document.createElement("canvas");
    canvas.width = frame.displayWidth;
    canvas.height = frame.displayHeight;
    canvas.getContext("2d").drawImage(frame, 0, 0);
    return canvas.toDataURL("image/jpeg", 0.75);
  } finally {
    frame?.close();
  }
}

port.onMessage.addListener(async function capture(request) {
  port.onMessage.removeListener(capture);
  const timeout = setTimeout(() => {
    cancel();
    port.disconnect();
  }, 450);
  const image = await grab(request).catch(() => null);
  clearTimeout(timeout);
  if (!canceled) port.postMessage(image);
});
