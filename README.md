# UNV Downloader

A minimal Chrome Extension (Manifest V3) that detects HTML5, HLS (`.m3u8`), and DASH streams on webpages, pairs split video and audio tracks, and merges them in-browser.

**[Download Page & Install Guide](https://akhilexh7.github.io/video-sniffer/)**

## Features

- **In-browser audio + video muxing** for DASH feeds (Instagram, Facebook, Reddit) using pure-JS MP4 box remuxing.
- **Multi-quality HLS** parsing (`.m3u8` master playlists and separate audio renditions) with OPFS disk buffering.
- **Customizable on-video button** with live size, corner position, icon style, color, opacity, background circle toggle, hover-only mode, and per-site hiding.
- **Optional local `yt-dlp` backend** over Chrome Native Messaging for YouTube, Spotify, and extractor-supported sites.

## Quick Install

1. Download [`unv-downloader-v1.0.zip`](https://akhilexh7.github.io/video-sniffer/unv-downloader-v1.0.zip) from the [download page](https://akhilexh7.github.io/video-sniffer/).
2. Extract the `unv-downloader` folder.
3. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select the extracted folder.
