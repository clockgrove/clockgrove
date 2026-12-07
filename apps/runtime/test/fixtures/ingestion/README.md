# Ingestion fixtures

The audio fixtures are original synthetic signals encoded with FFmpeg. They contain no third-party
recording or speech. The scripted transcription route supplies the testimony under test independently.

- `memo.ogg`: 65 s of a 440 Hz sine wave at 48 kHz, encoded as Opus at 12 kbit/s.
- `memo.m4a`: 2 s of the same signal, encoded as AAC at 16 kbit/s in MP4.
- `too-long.ogg`: 601 s of mono silence at 48 kHz, encoded as Opus at 6 kbit/s.

Generation: FFmpeg's `lavfi` inputs `sine=frequency=440:sample_rate=48000:duration=65`
(or duration 2) and `anullsrc=r=48000:cl=mono` with `-t 601`; encoders `libopus` and `aac`.

- `multiple-tracks.m4a`: two synthetic silent AAC tracks at 8 kHz, first limited to 16 frames and second to 601 s; generated with FFmpeg lavfi anullsrc inputs, `-map 0:a -map 1:a -t 601 -c:a aac -b:a 8k -frames:a:0 16`.

- `short.ogg`: a quarter-second synthetic 440 Hz tone encoded as Opus.
- `two-audio-tracks.ogg`: two simultaneous quarter-second Opus audio tracks at 440 Hz and 660 Hz. Both inputs are ordinary FFmpeg sine sources at 48 kHz.
