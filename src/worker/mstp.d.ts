// TypeScript's webworker lib lists MediaStreamTrackProcessor without the `track` member of its init
// (mediacapture-transform). Safari 18 constructs it from a track transferred to the worker (design §4.3).
interface MediaStreamTrackProcessorInit {
  track: MediaStreamTrack;
}
