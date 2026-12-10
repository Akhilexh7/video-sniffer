// mux/mp4-muxer.js

export function remuxMp4AndM4a(videoBuffer, audioBuffer) {
  console.log("[Muxer] Starting MP4 box-level remuxing...");

  // Some Instagram CDN responses already contain both tracks.  The network
  // detector can still see another MP4 response and label it as audio; do not
  // corrupt a perfectly playable muxed stream by merging it again.
  if (hasAudioTrack(videoBuffer)) {
    console.log("[Muxer] Video input already contains audio; skipping remux.");
    return new Blob([videoBuffer], { type: "video/mp4" });
  }

  // Instagram/DASH streams are frequently complete fragmented MP4 files.
  // They contain moof/mdat pairs rather than one top-level mdat.
  if (isFragmentedMp4(videoBuffer) || isFragmentedMp4(audioBuffer)) {
    const video = splitFragmentedMp4(videoBuffer);
    const audio = splitFragmentedMp4(audioBuffer);
    if (!video || !audio) {
      throw new Error("Cannot merge fragmented MP4 streams: one stream is missing an initialization segment or media fragments.");
    }
    return remuxFragmentedMp4(video.init, audio.init, video.segments, audio.segments, video.offsets, audio.offsets);
  }
  
  const videoFtypInfo = getBoxOffsetAndSize(videoBuffer, 'ftyp');
  const videoMdatInfo = getBoxOffsetAndSize(videoBuffer, 'mdat');
  const audioMdatInfo = getBoxOffsetAndSize(audioBuffer, 'mdat');
  
  if (!videoFtypInfo || !videoMdatInfo || !audioMdatInfo) {
    throw new Error("Invalid input files: missing ftyp or mdat boxes");
  }
  
  const mvhdInfo = getBoxOffsetAndSize(videoBuffer, 'moov.mvhd');
  const videoTrakInfo = getBoxOffsetAndSize(videoBuffer, 'moov.trak');
  const audioTrakInfo = getBoxOffsetAndSize(audioBuffer, 'moov.trak');
  
  if (!mvhdInfo || !videoTrakInfo || !audioTrakInfo) {
    throw new Error("Invalid input files: missing moov sub-boxes");
  }
  
  console.log("[Muxer] Extracting box bytes...");
  const ftypBytes = new Uint8Array(videoBuffer.slice(videoFtypInfo.boxHeaderOffset, videoFtypInfo.offset + videoFtypInfo.size));
  const mvhdBytes = new Uint8Array(videoBuffer.slice(mvhdInfo.boxHeaderOffset, mvhdInfo.offset + mvhdInfo.size));
  
  let videoTrakBytes = new Uint8Array(videoBuffer.slice(videoTrakInfo.boxHeaderOffset, videoTrakInfo.offset + videoTrakInfo.size));
  let audioTrakBytes = new Uint8Array(audioBuffer.slice(audioTrakInfo.boxHeaderOffset, audioTrakInfo.offset + audioTrakInfo.size));
  
  console.log("[Muxer] Setting audio track ID to 2...");
  const audioTkhdInfo = getBoxOffsetAndSize(audioTrakBytes.buffer, 'trak.tkhd');
  if (audioTkhdInfo) {
    const view = new DataView(audioTrakBytes.buffer, audioTrakBytes.byteOffset + audioTkhdInfo.offset, audioTkhdInfo.size);
    const version = view.getUint8(0);
    const idOffset = version === 1 ? 20 : 12;
    view.setUint32(idOffset, 2);
  }
  // Zero mdhd.duration (Media Header) on both traks — mdhd uses per-track timescale
  // and a stale duration here causes players to show wildly wrong total durations
  
  const newMoovPayloadSize = mvhdBytes.length + videoTrakBytes.length + audioTrakBytes.length;
  const newMoovSize = 8 + newMoovPayloadSize;
  const newHeaderSize = ftypBytes.length + newMoovSize;
  
  const newVideoSampleStart = newHeaderSize + 8; // ftyp + moov + 8 bytes mdat header
  const videoShift = newVideoSampleStart - videoMdatInfo.offset;
  
  console.log(`[Muxer] Shifting video track offsets by ${videoShift}...`);
  const upgradedVideoBuffer = upgradeStcoToCo64IfNeeded(videoTrakBytes.buffer, videoShift);
  if (upgradedVideoBuffer !== videoTrakBytes.buffer) {
    videoTrakBytes = new Uint8Array(upgradedVideoBuffer);
  } else {
    const videoStco = getBoxOffsetAndSize(videoTrakBytes.buffer, 'trak.mdia.minf.stbl.stco');
    if (videoStco) {
      shiftStco(videoTrakBytes.buffer, videoStco.offset, videoStco.size, videoShift);
    } else {
      const videoCo64 = getBoxOffsetAndSize(videoTrakBytes.buffer, 'trak.mdia.minf.stbl.co64');
      if (videoCo64) {
        shiftCo64(videoTrakBytes.buffer, videoCo64.offset, videoCo64.size, videoShift);
      }
    }
  }
  
  const newAudioSampleStart = newVideoSampleStart + videoMdatInfo.size;
  const audioShift = newAudioSampleStart - audioMdatInfo.offset;
  
  console.log(`[Muxer] Shifting audio track offsets by ${audioShift}...`);
  const upgradedAudioBuffer = upgradeStcoToCo64IfNeeded(audioTrakBytes.buffer, audioShift);
  if (upgradedAudioBuffer !== audioTrakBytes.buffer) {
    audioTrakBytes = new Uint8Array(upgradedAudioBuffer);
  } else {
    const audioStco = getBoxOffsetAndSize(audioTrakBytes.buffer, 'trak.mdia.minf.stbl.stco');
    if (audioStco) {
      shiftStco(audioTrakBytes.buffer, audioStco.offset, audioStco.size, audioShift);
    } else {
      const audioCo64 = getBoxOffsetAndSize(audioTrakBytes.buffer, 'trak.mdia.minf.stbl.co64');
      if (audioCo64) {
        shiftCo64(audioTrakBytes.buffer, audioCo64.offset, audioCo64.size, audioShift);
      }
    }
  }
  
  // Update next_track_ID to 3 in mvhd
  const mvhdView = new DataView(mvhdBytes.buffer, mvhdBytes.byteOffset + (mvhdInfo.offset - mvhdInfo.boxHeaderOffset), mvhdInfo.size);
  const mvhdVersion = mvhdView.getUint8(0);
  const nextTrackIdOffset = mvhdVersion === 1 ? 108 : 96;
  if (nextTrackIdOffset + 4 <= mvhdInfo.size) {
    mvhdView.setUint32(nextTrackIdOffset, 3);
  }
  // tkhd and mvhd use the movie timescale.  Preserve the real per-track
  // durations instead of writing zero (which several players report as an
  // unknown or wildly incorrect video length).
  const videoDuration = getTrackDurationInMovieTimescale(videoTrakBytes.buffer, mvhdView);
  const audioDuration = getTrackDurationInMovieTimescale(audioTrakBytes.buffer, mvhdView);
  setTrackMediaDuration(videoTrakBytes.buffer);
  setTrackMediaDuration(audioTrakBytes.buffer);
  setTrackDuration(videoTrakBytes.buffer, videoDuration);
  setTrackDuration(audioTrakBytes.buffer, audioDuration);
  setBoxDuration(mvhdView, Math.max(videoDuration, audioDuration));
  
  console.log("[Muxer] Writing merged file buffer...");
  const totalLength = newHeaderSize + 8 + videoMdatInfo.size + audioMdatInfo.size;
  const outBuffer = new ArrayBuffer(totalLength);
  const outView = new Uint8Array(outBuffer);
  
  let writeOffset = 0;
  outView.set(ftypBytes, writeOffset);
  writeOffset += ftypBytes.length;
  
  // Write new moov box
  const moovHeader = new Uint8Array(8);
  const moovHeaderView = new DataView(moovHeader.buffer);
  moovHeaderView.setUint32(0, newMoovSize);
  moovHeader.set([109, 111, 111, 118], 4); // "moov"
  outView.set(moovHeader, writeOffset);
  writeOffset += 8;
  
  outView.set(mvhdBytes, writeOffset);
  writeOffset += mvhdBytes.length;
  
  outView.set(videoTrakBytes, writeOffset);
  writeOffset += videoTrakBytes.length;
  
  outView.set(audioTrakBytes, writeOffset);
  writeOffset += audioTrakBytes.length;
  
  // Write mdat box header
  const mdatHeader = new Uint8Array(8);
  const mdatHeaderView = new DataView(mdatHeader.buffer);
  const totalMdatSize = 8 + videoMdatInfo.size + audioMdatInfo.size;
  mdatHeaderView.setUint32(0, totalMdatSize);
  mdatHeader.set([109, 100, 97, 116], 4); // "mdat"
  outView.set(mdatHeader, writeOffset);
  writeOffset += 8;
  
  // Write video samples
  const videoSamples = new Uint8Array(videoBuffer, videoMdatInfo.offset, videoMdatInfo.size);
  outView.set(videoSamples, writeOffset);
  writeOffset += videoMdatInfo.size;
  
  // Write audio samples
  const audioSamples = new Uint8Array(audioBuffer, audioMdatInfo.offset, audioMdatInfo.size);
  outView.set(audioSamples, writeOffset);
  
  console.log("[Muxer] Box remuxing complete. Created merged MP4 Blob.");
  return new Blob([outBuffer], { type: "video/mp4" });
}

function getTrackDurationInMovieTimescale(trakBuffer, mvhdView) {
  const mdhd = getBoxOffsetAndSize(trakBuffer, 'trak.mdia.mdhd');
  if (!mdhd) return 0;
  const view = new DataView(trakBuffer, mdhd.offset, mdhd.size);
  const version = view.getUint8(0);
  const timescaleOffset = version === 1 ? 20 : 12;
  const durationOffset = version === 1 ? 24 : 16;
  const timescale = view.getUint32(timescaleOffset);
  let duration = version === 1
    ? view.getUint32(durationOffset) * 0x100000000 + view.getUint32(durationOffset + 4)
    : view.getUint32(durationOffset);
  const sampleDuration = getSttsDuration(trakBuffer);
  if (sampleDuration > 0) duration = sampleDuration;
  const movieTimescale = mvhdView.getUint32(mvhdView.getUint8(0) === 1 ? 20 : 12);
  return timescale && movieTimescale ? Math.round(duration * movieTimescale / timescale) : 0;
}

function setBoxDuration(view, duration) {
  const offset = view.getUint8(0) === 1 ? 24 : 16;
  if (view.getUint8(0) === 1) {
    view.setUint32(offset, Math.floor(duration / 0x100000000));
    view.setUint32(offset + 4, duration % 0x100000000);
  } else {
    view.setUint32(offset, Math.min(duration, 0xffffffff));
  }
}

function setTrackDuration(trakBuffer, duration) {
  const tkhd = getBoxOffsetAndSize(trakBuffer, 'trak.tkhd');
  if (tkhd) setBoxDuration(new DataView(trakBuffer, tkhd.offset, tkhd.size), duration);
}

function setTrackMediaDuration(trakBuffer) {
  const mdhd = getBoxOffsetAndSize(trakBuffer, 'trak.mdia.mdhd');
  const duration = getSttsDuration(trakBuffer);
  if (mdhd && duration > 0) setBoxDuration(new DataView(trakBuffer, mdhd.offset, mdhd.size), duration);
}

function getSttsDuration(trakBuffer) {
  const stts = getBoxOffsetAndSize(trakBuffer, 'trak.mdia.minf.stbl.stts');
  if (!stts) return 0;
  const view = new DataView(trakBuffer, stts.offset, stts.size);
  const entryCount = view.getUint32(4);
  let duration = 0;
  for (let i = 0; i < entryCount && 16 + i * 8 <= stts.size; i++) {
    duration += view.getUint32(8 + i * 8) * view.getUint32(12 + i * 8);
  }
  return duration;
}

function isFragmentedMp4(buffer) {
  return !!getBoxOffsetAndSize(buffer, 'moov.mvex') && !!getBoxOffsetAndSize(buffer, 'moof');
}

function hasAudioTrack(buffer) {
  const moov = getBoxOffsetAndSize(buffer, 'moov');
  if (!moov) return false;
  const bytes = new Uint8Array(buffer, moov.offset, moov.size);
  for (let i = 0; i + 4 <= bytes.length; i++) {
    if (bytes[i] === 115 && bytes[i + 1] === 111 && bytes[i + 2] === 117 && bytes[i + 3] === 110) return true; // soun
  }
  return false;
}

function splitFragmentedMp4(buffer) {
  const view = new DataView(buffer);
  const boxes = [];
  for (let offset = 0; offset + 8 <= buffer.byteLength;) {
    let size = view.getUint32(offset);
    if (size === 1) size = view.getUint32(offset + 8) * 0x100000000 + view.getUint32(offset + 12);
    if (!size) size = buffer.byteLength - offset;
    if (size < 8 || offset + size > buffer.byteLength) return null;
    boxes.push({ offset, size, type: String.fromCharCode(...new Uint8Array(buffer, offset + 4, 4)) });
    offset += size;
  }
  const firstMoof = boxes.findIndex((box) => box.type === 'moof');
  if (firstMoof < 1) return null;
  const init = buffer.slice(0, boxes[firstMoof].offset);
  const segments = [];
  const offsets = [];
  for (let i = firstMoof; i < boxes.length;) {
    if (boxes[i].type !== 'moof') { i++; continue; }
    // A media segment is a moof followed by its mdat box(es).  Index boxes such as
    // sidx/mfra describe the original file layout and would be wrong after
    // merging, so they are left out.
    const start = boxes[i].offset;
    let end = boxes[i].offset + boxes[i].size;
    while (++i < boxes.length && boxes[i].type !== 'moof') {
      if (boxes[i].type === 'mdat' && boxes[i].offset === end) {
        end = boxes[i].offset + boxes[i].size;
      }
    }
    segments.push(buffer.slice(start, end));
    offsets.push(start);
  }
  return segments.length ? { init, segments, offsets } : null;
}

function getBoxOffsetAndSize(buffer, path) {
  const parts = path.split('.');
  let offset = 0;
  let size = buffer.byteLength;
  const view = new DataView(buffer);
  
  for (const part of parts) {
    let found = false;
    let subOffset = offset;
    const end = offset + size;
    let boxHeaderOffset = 0;
    while (subOffset < end) {
      if (subOffset + 8 > end) break;
      let boxSize = view.getUint32(subOffset);
      const typeBytes = new Uint8Array(buffer, subOffset + 4, 4);
      const type = String.fromCharCode(...typeBytes);
      let headerSize = 8;
      if (boxSize === 1) {
        if (subOffset + 16 > end) break;
        const high = view.getUint32(subOffset + 8);
        const low = view.getUint32(subOffset + 12);
        boxSize = high * 0x100000000 + low;
        headerSize = 16;
      }
      const actualSize = boxSize === 0 ? end - subOffset : boxSize;
      if (type === part) {
        boxHeaderOffset = subOffset;
        offset = subOffset + headerSize;
        size = actualSize - headerSize;
        found = true;
        break;
      }
      subOffset += actualSize;
    }
    if (!found) return null;
    if (part === parts[parts.length - 1]) {
      return { offset, size, boxHeaderOffset };
    }
  }
  return null;
}

function shiftStco(buffer, offset, size, shift) {
  const view = new DataView(buffer, offset, size);
  const entryCount = view.getUint32(4);
  let subOffset = 8;
  for (let i = 0; i < entryCount; i++) {
    const val = view.getUint32(subOffset);
    view.setUint32(subOffset, val + shift);
    subOffset += 4;
  }
}

function shiftCo64(buffer, offset, size, shift) {
  const view = new DataView(buffer, offset, size);
  const entryCount = view.getUint32(4);
  let subOffset = 8;
  for (let i = 0; i < entryCount; i++) {
    const high = view.getUint32(subOffset);
    const low = view.getUint32(subOffset + 4);
    const val = high * 0x100000000 + low;
    const newVal = val + shift;
    view.setUint32(subOffset, Math.floor(newVal / 0x100000000));
    view.setUint32(subOffset + 4, newVal % 0x100000000);
    subOffset += 8;
  }
}

function upgradeStcoToCo64IfNeeded(trakBuffer, shift) {
  const stcoInfo = getBoxOffsetAndSize(trakBuffer, 'trak.mdia.minf.stbl.stco');
  if (!stcoInfo) return trakBuffer;

  const view = new DataView(trakBuffer, stcoInfo.offset, stcoInfo.size);
  const entryCount = view.getUint32(4);
  
  let needsUpgrade = false;
  let subOffset = 8;
  for (let i = 0; i < entryCount; i++) {
    const val = view.getUint32(subOffset);
    if (val + shift > 0xffffffff) {
      needsUpgrade = true;
      break;
    }
    subOffset += 4;
  }

  if (!needsUpgrade) {
    return trakBuffer;
  }

  console.log(`[Muxer] Upgrading stco box to co64 due to 32-bit offset overflow...`);

  const diff = entryCount * 4;
  const newTrakBuffer = new ArrayBuffer(trakBuffer.byteLength + diff);
  const newTrakView = new Uint8Array(newTrakBuffer);
  const oldTrakView = new Uint8Array(trakBuffer);

  const copyPos = stcoInfo.offset + 8;
  newTrakView.set(oldTrakView.subarray(0, copyPos), 0);

  const oldView = new DataView(trakBuffer);
  const newView = new DataView(newTrakBuffer);
  let oldEntryOffset = stcoInfo.offset + 8;
  let newEntryOffset = stcoInfo.offset + 8;

  for (let i = 0; i < entryCount; i++) {
    const val = oldView.getUint32(oldEntryOffset);
    const newVal = val + shift;
    newView.setUint32(newEntryOffset, Math.floor(newVal / 0x100000000));
    newView.setUint32(newEntryOffset + 4, newVal % 0x100000000);
    oldEntryOffset += 4;
    newEntryOffset += 8;
  }

  const oldStcoEnd = stcoInfo.boxHeaderOffset + (stcoInfo.size + 8);
  newTrakView.set(oldTrakView.subarray(oldStcoEnd), newEntryOffset);

  const typeOffset = stcoInfo.boxHeaderOffset + 4;
  newTrakView.set([99, 111, 54, 52], typeOffset);

  const ancestors = [
    'trak',
    'trak.mdia',
    'trak.mdia.minf',
    'trak.mdia.minf.stbl'
  ];

  const oldStcoSize = newView.getUint32(stcoInfo.boxHeaderOffset);
  newView.setUint32(stcoInfo.boxHeaderOffset, oldStcoSize + diff);

  for (const path of ancestors) {
    const info = getBoxOffsetAndSize(newTrakBuffer, path);
    if (info) {
      const oldSize = newView.getUint32(info.boxHeaderOffset);
      newView.setUint32(info.boxHeaderOffset, oldSize + diff);
    }
  }

  return newTrakBuffer;
}

// videoOffsets / audioOffsets (optional): where each segment started in its
// original file.  Needed to fix fragments whose tfhd carries an absolute
// base_data_offset, which would otherwise point at the wrong bytes.
export function remuxFragmentedMp4(videoInit, audioInit, videoSegments, audioSegments, videoOffsets = null, audioOffsets = null) {
  console.log("[Muxer] Starting fragmented MP4 box-level remuxing...");

  const videoFtypInfo = getBoxOffsetAndSize(videoInit, 'ftyp');
  const mvhdInfo = getBoxOffsetAndSize(videoInit, 'moov.mvhd');
  const videoTrakInfo = getBoxOffsetAndSize(videoInit, 'moov.trak');
  const audioTrakInfo = getBoxOffsetAndSize(audioInit, 'moov.trak');

  if (!videoFtypInfo || !mvhdInfo || !videoTrakInfo || !audioTrakInfo) {
    throw new Error("Invalid input fragmented MP4 init segment files: missing ftyp, mvhd, or trak boxes");
  }

  const videoTrexInfo = getBoxOffsetAndSize(videoInit, 'moov.mvex.trex');
  const audioTrexInfo = getBoxOffsetAndSize(audioInit, 'moov.mvex.trex');

  console.log("[Muxer] Extracting box bytes for fragmented MP4...");
  const ftypBytes = new Uint8Array(videoInit.slice(videoFtypInfo.boxHeaderOffset, videoFtypInfo.offset + videoFtypInfo.size));
  const mvhdBytes = new Uint8Array(videoInit.slice(mvhdInfo.boxHeaderOffset, mvhdInfo.offset + mvhdInfo.size));
  
  // Update next_track_ID to 3 in mvhd
  const mvhdView = new DataView(mvhdBytes.buffer, mvhdBytes.byteOffset + (mvhdInfo.offset - mvhdInfo.boxHeaderOffset), mvhdInfo.size);
  const mvhdVersion = mvhdView.getUint8(0);
  const nextTrackIdOffset = mvhdVersion === 1 ? 108 : 96;
  if (nextTrackIdOffset + 4 <= mvhdInfo.size) {
    mvhdView.setUint32(nextTrackIdOffset, 3);
  }
  // Zero out the mvhd duration so the merged fMP4 file doesn't inherit a
  // stale per-stream duration that confuses players ("5 min shows as 13 hrs").
  // Duration 0 = "unknown" for fragmented MP4; the actual duration comes from fragments.
  const durationOffset = mvhdVersion === 1 ? 24 : 16;
  if (mvhdVersion === 1) {
    mvhdView.setUint32(durationOffset, 0);
    mvhdView.setUint32(durationOffset + 4, 0);
  } else {
    mvhdView.setUint32(durationOffset, 0);
  }
  
  const videoTrakBytes = new Uint8Array(videoInit.slice(videoTrakInfo.boxHeaderOffset, videoTrakInfo.offset + videoTrakInfo.size));
  const audioTrakBytes = new Uint8Array(audioInit.slice(audioTrakInfo.boxHeaderOffset, audioTrakInfo.offset + audioTrakInfo.size));

  console.log("[Muxer] Setting fragmented audio track ID to 2...");
  const audioTkhdInfo = getBoxOffsetAndSize(audioTrakBytes.buffer, 'trak.tkhd');
  if (audioTkhdInfo) {
    const view = new DataView(audioTrakBytes.buffer, audioTrakBytes.byteOffset + audioTkhdInfo.offset, audioTkhdInfo.size);
    const version = view.getUint8(0);
    const idOffset = version === 1 ? 20 : 12;
    view.setUint32(idOffset, 2);
    // Zero out tkhd.duration to prevent stale duration on merged fMP4 file
    const tkhdDurOffset = version === 1 ? 28 : 20;
    if (version === 1) { view.setUint32(tkhdDurOffset, 0); view.setUint32(tkhdDurOffset + 4, 0); }
    else { view.setUint32(tkhdDurOffset, 0); }
  }
  // Zero tkhd.duration on the video trak
  const videoTkhdInfo = getBoxOffsetAndSize(videoTrakBytes.buffer, 'trak.tkhd');
  if (videoTkhdInfo) {
    const view = new DataView(videoTrakBytes.buffer, videoTrakBytes.byteOffset + videoTkhdInfo.offset, videoTkhdInfo.size);
    const version = view.getUint8(0);
    const tkhdDurOffset = version === 1 ? 28 : 20;
    if (version === 1) { view.setUint32(tkhdDurOffset, 0); view.setUint32(tkhdDurOffset + 4, 0); }
    else { view.setUint32(tkhdDurOffset, 0); }
  }
  // Zero mdhd.duration (Media Header) on both traks
  const audioMdhdInfo = getBoxOffsetAndSize(audioTrakBytes.buffer, 'trak.mdia.mdhd');
  if (audioMdhdInfo) {
    const view = new DataView(audioTrakBytes.buffer, audioTrakBytes.byteOffset + audioMdhdInfo.offset, audioMdhdInfo.size);
    const version = view.getUint8(0);
    const mdhdDurOffset = version === 1 ? 24 : 16;
    if (version === 1) { view.setUint32(mdhdDurOffset, 0); view.setUint32(mdhdDurOffset + 4, 0); }
    else { view.setUint32(mdhdDurOffset, 0); }
  }
  const videoMdhdInfo = getBoxOffsetAndSize(videoTrakBytes.buffer, 'trak.mdia.mdhd');
  if (videoMdhdInfo) {
    const view = new DataView(videoTrakBytes.buffer, videoTrakBytes.byteOffset + videoMdhdInfo.offset, videoMdhdInfo.size);
    const version = view.getUint8(0);
    const mdhdDurOffset = version === 1 ? 24 : 16;
    if (version === 1) { view.setUint32(mdhdDurOffset, 0); view.setUint32(mdhdDurOffset + 4, 0); }
    else { view.setUint32(mdhdDurOffset, 0); }
  }

  // Handle mvex and trex boxes
  let mvexBox = null;
  if (videoTrexInfo && audioTrexInfo) {
    const videoTrexBytes = new Uint8Array(videoInit.slice(videoTrexInfo.boxHeaderOffset, videoTrexInfo.offset + videoTrexInfo.size));
    const audioTrexBytes = new Uint8Array(audioInit.slice(audioTrexInfo.boxHeaderOffset, audioTrexInfo.offset + audioTrexInfo.size));

    const audioTrexPayloadView = new DataView(audioTrexBytes.buffer, audioTrexBytes.byteOffset, audioTrexBytes.byteLength);
    audioTrexPayloadView.setUint32(12, 2);

    const newMvexPayloadSize = videoTrexBytes.length + audioTrexBytes.length;
    const newMvexSize = 8 + newMvexPayloadSize;
    mvexBox = new Uint8Array(newMvexSize);
    const mvexView = new DataView(mvexBox.buffer);
    mvexView.setUint32(0, newMvexSize);
    mvexBox.set([109, 118, 101, 120], 4); // "mvex"
    mvexBox.set(videoTrexBytes, 8);
    mvexBox.set(audioTrexBytes, 8 + videoTrexBytes.length);
  }

  const newMoovPayloadSize = mvhdBytes.length + videoTrakBytes.length + audioTrakBytes.length + (mvexBox ? mvexBox.length : 0);
  const newMoovSize = 8 + newMoovPayloadSize;

  const mergedInitBuffer = new ArrayBuffer(ftypBytes.length + newMoovSize);
  const outView = new Uint8Array(mergedInitBuffer);

  let writeOffset = 0;
  outView.set(ftypBytes, writeOffset);
  writeOffset += ftypBytes.length;

  const moovHeader = new Uint8Array(8);
  const moovHeaderView = new DataView(moovHeader.buffer);
  moovHeaderView.setUint32(0, newMoovSize);
  moovHeader.set([109, 111, 111, 118], 4); // "moov"
  outView.set(moovHeader, writeOffset);
  writeOffset += 8;

  outView.set(mvhdBytes, writeOffset);
  writeOffset += mvhdBytes.length;

  outView.set(videoTrakBytes, writeOffset);
  writeOffset += videoTrakBytes.length;

  outView.set(audioTrakBytes, writeOffset);
  writeOffset += audioTrakBytes.length;

  if (mvexBox) {
    outView.set(mvexBox, writeOffset);
    writeOffset += mvexBox.length;
  }

  console.log("[Muxer] Merged init segment created. Interleaving segments and rewriting audio track IDs...");
  const finalBuffers = [mergedInitBuffer];
  let position = mergedInitBuffer.byteLength;

  // Copies a segment (so cached input buffers are not modified), sets its track
  // id and moves any absolute base_data_offset to the segment's new position.
  const placeSegment = (segBuffer, trackId, originalOffset) => {
    const copyBuffer = segBuffer.slice(0);
    const shift = typeof originalOffset === "number" ? position - originalOffset : 0;
    rewriteTfhd(copyBuffer, trackId, shift);
    finalBuffers.push(copyBuffer);
    position += copyBuffer.byteLength;
  };

  const maxLen = Math.max(videoSegments.length, audioSegments.length);
  for (let i = 0; i < maxLen; i++) {
    if (i < videoSegments.length) {
      placeSegment(videoSegments[i], null, videoOffsets ? videoOffsets[i] : null);
    }
    if (i < audioSegments.length) {
      placeSegment(audioSegments[i], 2, audioOffsets ? audioOffsets[i] : null);
    }
  }

  // Players that read the header length (Android gallery, many phone apps) show
  // 0:00 for a fragmented file and seek poorly, so save a regular MP4 instead.
  return finalizeMergedMp4(finalBuffers);
}

// Walks every moof/traf/tfhd in `buffer`.  Sets track_ID when `trackId` is
// given, and adds `offsetShift` to base_data_offset when the tfhd has one
// (flag 0x000001).  Fragments using default-base-is-moof need no shift.
function rewriteTfhd(buffer, trackId, offsetShift) {
  const view = new DataView(buffer);
  const len = buffer.byteLength;
  const readSize = (at, limit) => {
    const size = view.getUint32(at);
    if (size === 1 && at + 16 <= limit) return { size: view.getUint32(at + 8) * 0x100000000 + view.getUint32(at + 12), header: 16 };
    return { size: size === 0 ? limit - at : size, header: 8 };
  };
  const typeAt = (at) => String.fromCharCode(view.getUint8(at + 4), view.getUint8(at + 5), view.getUint8(at + 6), view.getUint8(at + 7));

  for (let offset = 0; offset + 8 <= len;) {
    const box = readSize(offset, len);
    if (box.size < 8) break;
    if (typeAt(offset) === "moof") {
      const moofEnd = Math.min(len, offset + box.size);
      for (let sub = offset + box.header; sub + 8 <= moofEnd;) {
        const subBox = readSize(sub, moofEnd);
        if (subBox.size < 8) break;
        if (typeAt(sub) === "traf") {
          const trafEnd = Math.min(moofEnd, sub + subBox.size);
          for (let t = sub + subBox.header; t + 8 <= trafEnd;) {
            const tBox = readSize(t, trafEnd);
            if (tBox.size < 8) break;
            if (typeAt(t) === "tfhd" && t + 16 <= trafEnd) {
              const flags = view.getUint32(t + 8) & 0xffffff;
              if (trackId) view.setUint32(t + 12, trackId);
              if ((flags & 0x1) && offsetShift && t + 24 <= trafEnd) {
                const oldBase = view.getUint32(t + 16) * 0x100000000 + view.getUint32(t + 20);
                const newBase = Math.max(0, oldBase + offsetShift);
                view.setUint32(t + 16, Math.floor(newBase / 0x100000000));
                view.setUint32(t + 20, newBase % 0x100000000);
              }
              break;
            }
            t += tBox.size;
          }
        }
        sub += subBox.size;
      }
    }
    offset += box.size;
  }
}

function rewriteTfhdTrackId(buffer, targetTrackId) {
  const view = new DataView(buffer);
  const len = buffer.byteLength;
  let offset = 0;

  while (offset + 8 <= len) {
    const boxSize = view.getUint32(offset);
    const boxType = String.fromCharCode(
      view.getUint8(offset + 4),
      view.getUint8(offset + 5),
      view.getUint8(offset + 6),
      view.getUint8(offset + 7)
    );

    const actualSize = boxSize === 1 ? (view.getUint32(offset + 8) * 0x100000000 + view.getUint32(offset + 12)) : boxSize;
    const headerSize = boxSize === 1 ? 16 : 8;

    if (boxType === "moof") {
      let subOffset = offset + headerSize;
      const moofEnd = offset + (boxSize === 0 ? len - offset : actualSize);
      while (subOffset + 8 <= moofEnd) {
        const subSize = view.getUint32(subOffset);
        const subType = String.fromCharCode(
          view.getUint8(subOffset + 4),
          view.getUint8(subOffset + 5),
          view.getUint8(subOffset + 6),
          view.getUint8(subOffset + 7)
        );
        const subActualSize = subSize === 1 ? (view.getUint32(subOffset + 8) * 0x100000000 + view.getUint32(subOffset + 12)) : subSize;
        const subHeaderSize = subSize === 1 ? 16 : 8;

        if (subType === "traf") {
          let trafOffset = subOffset + subHeaderSize;
          const trafEnd = subOffset + subActualSize;
          while (trafOffset + 8 <= trafEnd) {
            const trafSubSize = view.getUint32(trafOffset);
            const trafSubType = String.fromCharCode(
              view.getUint8(trafOffset + 4),
              view.getUint8(trafOffset + 5),
              view.getUint8(trafOffset + 6),
              view.getUint8(trafOffset + 7)
            );

            if (trafSubType === "tfhd") {
              if (trafOffset + 16 <= len) {
                view.setUint32(trafOffset + 12, targetTrackId);
              }
              break;
            }
            trafOffset += (trafSubSize === 1 ? (view.getUint32(trafOffset + 8) * 0x100000000 + view.getUint32(trafOffset + 12)) : trafSubSize);
          }
        }
        subOffset += subActualSize;
      }
    }

    offset += (boxSize === 0 ? len - offset : actualSize);
  }
}

// ---------------------------------------------------------------------------
// Fragmented -> regular MP4.
//
// A merged DASH/CMAF file (moov + moof/mdat pairs, mvhd duration 0) plays in
// browsers, but Android's gallery and many phone players read the length from
// mvhd/tkhd/mdhd and show 0:00, and with no index (sidx/stbl) they cannot seek
// cleanly, so scrubbing stutters.  This rewrites the file as an ordinary MP4:
// full sample tables (stts/ctts/stss/stsc/stsz/stco|co64) in a moov placed
// before one mdat ("faststart"), with real durations everywhere.  Sample bytes
// are copied unchanged, so there is no re-encode and no quality change.
// Returns an ArrayBuffer, or null when the input is not a fragmented MP4.
export function defragmentMp4(input) {
  const buf = input instanceof ArrayBuffer ? input : input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength);
  const dv = new DataView(buf);
  const u8 = new Uint8Array(buf);
  const typeAt = (at) => String.fromCharCode(u8[at + 4], u8[at + 5], u8[at + 6], u8[at + 7]);
  const u64 = (at) => dv.getUint32(at) * 0x100000000 + dv.getUint32(at + 4);
  const children = (start, end) => {
    const out = [];
    for (let at = start; at + 8 <= end;) {
      let size = dv.getUint32(at), header = 8;
      if (size === 1) { size = u64(at + 8); header = 16; }
      else if (size === 0) size = end - at;
      if (size < header || at + size > end) break;
      out.push({ type: typeAt(at), start: at, end: at + size, body: at + header });
      at += size;
    }
    return out;
  };
  const find = (list, type) => list.find((b) => b.type === type);

  const top = children(0, buf.byteLength);
  const moov = find(top, 'moov');
  if (!moov || !top.some((b) => b.type === 'moof')) return null;
  const moovKids = children(moov.body, moov.end);
  const mvhd = find(moovKids, 'mvhd');
  if (!mvhd) return null;
  const mvhdV = u8[mvhd.body];
  const movieScale = dv.getUint32(mvhd.body + (mvhdV === 1 ? 20 : 12)) || 1000;

  // trex defaults per track
  const trex = {};
  const mvex = find(moovKids, 'mvex');
  if (mvex) for (const b of children(mvex.body, mvex.end)) {
    if (b.type !== 'trex') continue;
    trex[dv.getUint32(b.body + 4)] = { duration: dv.getUint32(b.body + 12), size: dv.getUint32(b.body + 16), flags: dv.getUint32(b.body + 20) };
  }

  // tracks
  const tracks = {};
  for (const trak of moovKids.filter((b) => b.type === 'trak')) {
    const tk = children(trak.body, trak.end);
    const tkhd = find(tk, 'tkhd'); const mdia = find(tk, 'mdia');
    if (!tkhd || !mdia) return null;
    const id = dv.getUint32(tkhd.body + (u8[tkhd.body] === 1 ? 20 : 12));
    const mdhd = find(children(mdia.body, mdia.end), 'mdhd');
    const scale = mdhd ? dv.getUint32(mdhd.body + (u8[mdhd.body] === 1 ? 20 : 12)) : movieScale;
    tracks[id] = { id, trak, scale, samples: [], chunks: [] };
  }

  // walk fragments
  for (const moof of top.filter((b) => b.type === 'moof')) {
    let prevEnd = moof.start;
    for (const traf of children(moof.body, moof.end).filter((b) => b.type === 'traf')) {
      const tb = children(traf.body, traf.end);
      const tfhd = find(tb, 'tfhd');
      if (!tfhd) continue;
      const tf = dv.getUint32(tfhd.body) & 0xffffff;
      const id = dv.getUint32(tfhd.body + 4);
      const T = tracks[id];
      if (!T) continue;
      const d = trex[id] || { duration: 0, size: 0, flags: 0 };
      let p = tfhd.body + 8;
      let base = moof.start;
      if (tf & 0x1) { base = u64(p); p += 8; }
      else if (!(tf & 0x20000)) base = prevEnd;   // ISO 14496-12: continues after the previous traf's data
      if (tf & 0x2) p += 4;
      const defDur = (tf & 0x8) ? dv.getUint32((p += 4) - 4) : d.duration;
      const defSize = (tf & 0x10) ? dv.getUint32((p += 4) - 4) : d.size;
      const defFlags = (tf & 0x20) ? dv.getUint32((p += 4) - 4) : d.flags;
      if (tf & 0x10000) continue; // duration-is-empty
      let cursor = base;
      for (const trun of tb.filter((b) => b.type === 'trun')) {
        const v = u8[trun.body];
        const rf = dv.getUint32(trun.body) & 0xffffff;
        const n = dv.getUint32(trun.body + 4);
        let q = trun.body + 8;
        if (rf & 0x1) { cursor = base + dv.getInt32(q); q += 4; }
        let firstFlags = null;
        if (rf & 0x4) { firstFlags = dv.getUint32(q); q += 4; }
        const chunk = { offset: cursor, size: 0, count: n };
        for (let i = 0; i < n; i++) {
          const dur = (rf & 0x100) ? dv.getUint32((q += 4) - 4) : defDur;
          const size = (rf & 0x200) ? dv.getUint32((q += 4) - 4) : defSize;
          let flags = (rf & 0x400) ? dv.getUint32((q += 4) - 4) : defFlags;
          if (i === 0 && firstFlags !== null) flags = firstFlags;
          const cto = (rf & 0x800) ? (v === 1 ? dv.getInt32((q += 4) - 4) : dv.getUint32((q += 4) - 4)) : 0;
          T.samples.push({ dur, size, cto, sync: !(flags & 0x10000) });
          chunk.size += size;
        }
        if (n) T.chunks.push(chunk);
        cursor += chunk.size;
        if (cursor > buf.byteLength) throw new Error('Fragment data runs past the end of the file.');
      }
      prevEnd = cursor;
    }
  }
  const ids = Object.keys(tracks).map(Number);
  if (!ids.length || ids.some((id) => !tracks[id].samples.length)) return null;

  // box writers
  const box = (type, ...parts) => {
    const len = 8 + parts.reduce((s, p) => s + p.length, 0);
    const out = new Uint8Array(len);
    new DataView(out.buffer).setUint32(0, len);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    let at = 8; for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
  };
  const words = (arr, ver = 0) => {            // full box payload: version/flags + 32-bit words
    const out = new Uint8Array(4 + arr.length * 4); const v = new DataView(out.buffer);
    v.setUint32(0, ver << 24); arr.forEach((w, i) => v.setUint32(4 + i * 4, w >>> 0)); return out;
  };
  const copy = (b) => u8.slice(b.start, b.end);
  const setDuration = (bytes, ver, at32, at64, value) => {
    const v = new DataView(bytes.buffer, bytes.byteOffset);
    if (ver === 1) { v.setUint32(at64, Math.floor(value / 0x100000000)); v.setUint32(at64 + 4, value % 0x100000000); }
    else v.setUint32(at32, Math.min(value, 0xffffffff));
  };

  for (const id of ids) {
    const T = tracks[id];
    T.mediaDur = T.samples.reduce((s, x) => s + x.dur, 0);
    T.movieDur = Math.round(T.mediaDur * movieScale / T.scale);
  }
  const movieDur = Math.max(...ids.map((id) => tracks[id].movieDur));
  const mdatPayload = ids.reduce((s, id) => s + tracks[id].chunks.reduce((a, c) => a + c.size, 0), 0);
  const big = mdatPayload + buf.byteLength > 0xfff00000;   // offsets may pass 4 GB -> co64

  const buildStbl = (T, stbl, chunkOffsets) => {
    const s = T.samples;
    const stts = []; for (const x of s) { const l = stts[stts.length - 1]; if (l && l[1] === x.dur) l[0]++; else stts.push([1, x.dur]); }
    const out = [copy(find(children(stbl.body, stbl.end), 'stsd'))];
    out.push(box('stts', words([stts.length, ...stts.flat()])));
    if (s.some((x) => x.cto)) {
      const ct = []; for (const x of s) { const l = ct[ct.length - 1]; if (l && l[1] === x.cto) l[0]++; else ct.push([1, x.cto]); }
      out.push(box('ctts', words([ct.length, ...ct.flat()], s.some((x) => x.cto < 0) ? 1 : 0)));
    }
    if (s.some((x) => !x.sync)) {
      const ss = []; s.forEach((x, i) => { if (x.sync) ss.push(i + 1); });
      out.push(box('stss', words([ss.length, ...ss])));
    }
    const sc = []; T.chunks.forEach((c, i) => { const l = sc[sc.length - 1]; if (!l || l[1] !== c.count) sc.push([i + 1, c.count, 1]); });
    out.push(box('stsc', words([sc.length, ...sc.flat()])));
    out.push(box('stsz', words([0, s.length, ...s.map((x) => x.size)])));
    if (big) {
      const p = new Uint8Array(8 + chunkOffsets.length * 8); const v = new DataView(p.buffer);
      v.setUint32(4, chunkOffsets.length);
      chunkOffsets.forEach((o, i) => { v.setUint32(8 + i * 8, Math.floor(o / 0x100000000)); v.setUint32(12 + i * 8, o % 0x100000000); });
      out.push(box('co64', p));
    } else out.push(box('stco', words([chunkOffsets.length, ...chunkOffsets])));
    return box('stbl', ...out);
  };

  const buildMoov = (offsetsById) => {
    const parts = [];
    for (const b of moovKids) {
      if (b.type === 'mvex') continue;
      if (b.type === 'mvhd') { const m = copy(b); setDuration(m, mvhdV, 8 + 16, 8 + 24, movieDur); parts.push(m); continue; }
      if (b.type !== 'trak') { parts.push(copy(b)); continue; }
      const T = Object.values(tracks).find((t) => t.trak.start === b.start);
      const trakParts = [];
      for (const c of children(b.body, b.end)) {
        if (c.type === 'tkhd') { const m = copy(c); setDuration(m, u8[c.body], 8 + 20, 8 + 28, T.movieDur); trakParts.push(m); }
        else if (c.type === 'mdia') {
          const mdiaParts = [];
          for (const m of children(c.body, c.end)) {
            if (m.type === 'mdhd') { const x = copy(m); setDuration(x, u8[m.body], 8 + 16, 8 + 24, T.mediaDur); mdiaParts.push(x); }
            else if (m.type === 'minf') {
              const minfParts = children(m.body, m.end).map((k) => (k.type === 'stbl' ? buildStbl(T, k, offsetsById[T.id]) : copy(k)));
              mdiaParts.push(box('minf', ...minfParts));
            } else mdiaParts.push(copy(m));
          }
          trakParts.push(box('mdia', ...mdiaParts));
        } else if (c.type === 'edts') {
          // Fragmented files often carry an edit with segment_duration 0, meaning
          // "to the end".  In a regular MP4 that is a zero-length edit and players
          // drop the track (audio goes silent), so give it the real length.
          const e = copy(c); const ev = new DataView(e.buffer);
          for (const k of children(c.body, c.end)) {
            if (k.type !== 'elst') continue;
            const ver = u8[k.body], n = dv.getUint32(k.body + 4), step = ver === 1 ? 20 : 12;
            let at = k.body + 8 - c.start;                      // position inside the copied edts
            for (let i = 0; i < n; i++, at += step) {
              const seg = ver === 1 ? ev.getUint32(at) * 0x100000000 + ev.getUint32(at + 4) : ev.getUint32(at);
              const mt = ver === 1 ? ev.getInt32(at + 8) * 0x100000000 + ev.getUint32(at + 12) : ev.getInt32(at + 4);
              if (seg !== 0 || mt < 0) continue;
              const len = Math.max(0, Math.round((T.mediaDur - mt) * movieScale / T.scale));
              if (ver === 1) { ev.setUint32(at, Math.floor(len / 0x100000000)); ev.setUint32(at + 4, len % 0x100000000); }
              else ev.setUint32(at, Math.min(len, 0xffffffff));
            }
          }
          trakParts.push(e);
        } else trakParts.push(copy(c));
      }
      parts.push(box('trak', ...trakParts));
    }
    return box('moov', ...parts);
  };

  // chunks keep the original interleaving order inside the new mdat
  const order = [];
  for (const id of ids) tracks[id].chunks.forEach((c) => order.push({ id, c }));
  order.sort((a, b) => a.c.offset - b.c.offset);

  const ftyp = box('ftyp', new Uint8Array([105, 115, 111, 109, 0, 0, 2, 0, 105, 115, 111, 109, 105, 115, 111, 50, 109, 112, 52, 49])); // isom, 512, [isom iso2 mp41]
  const dummy = {}; for (const id of ids) dummy[id] = tracks[id].chunks.map(() => 0);
  const moovSize = buildMoov(dummy).length;                       // offsets don't change the size
  const mdatHeader = mdatPayload + 8 > 0xffffffff ? 16 : 8;
  let pos = ftyp.length + moovSize + mdatHeader;
  const offsets = {}; for (const id of ids) offsets[id] = [];
  for (const o of order) { o.c.newOffset = pos; pos += o.c.size; }
  for (const id of ids) offsets[id] = tracks[id].chunks.map((c) => c.newOffset);
  const moovBytes = buildMoov(offsets);

  const out = new Uint8Array(ftyp.length + moovBytes.length + mdatHeader + mdatPayload);
  const ov = new DataView(out.buffer);
  let at = 0;
  out.set(ftyp, at); at += ftyp.length;
  out.set(moovBytes, at); at += moovBytes.length;
  if (mdatHeader === 16) { ov.setUint32(at, 1); ov.setUint32(at + 8, Math.floor((mdatPayload + 16) / 0x100000000)); ov.setUint32(at + 12, (mdatPayload + 16) % 0x100000000); }
  else ov.setUint32(at, mdatPayload + 8);
  out.set([109, 100, 97, 116], at + 4); at += mdatHeader;
  for (const o of order) { out.set(u8.subarray(o.c.offset, o.c.offset + o.c.size), at); at += o.c.size; }
  return out.buffer;
}

// Joins a merged fragmented output and converts it to a regular MP4.  Runs
// synchronously so remuxFragmentedMp4 keeps returning a Blob.  Very large files
// (over ~1.5 GB, where a second in-memory copy could exhaust the tab) and any
// conversion error keep the fragmented file, so a download is never lost.
function finalizeMergedMp4(parts) {
  const total = parts.reduce((s, p) => s + p.byteLength, 0);
  if (total < 1.5 * 1024 * 1024 * 1024) {
    try {
      const joined = new Uint8Array(total);
      let at = 0;
      for (const p of parts) { joined.set(new Uint8Array(p), at); at += p.byteLength; }
      const fixed = defragmentMp4(joined.buffer);
      if (fixed) return new Blob([fixed], { type: 'video/mp4' });
    } catch (err) {
      console.warn('[Muxer] Could not convert to a regular MP4; saving the fragmented file.', err);
    }
  }
  return new Blob(parts, { type: 'video/mp4' });
}
