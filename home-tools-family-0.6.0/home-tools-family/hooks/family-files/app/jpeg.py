"""Small, strict JPEG checker for chat pictures (standard library only).

- Accepts only baseline/progressive JPEG (the phone app re-encodes every picture to JPEG first).
- Removes every metadata block (EXIF incl. GPS location, XMP, comments, maker notes) and keeps only
  the blocks needed to draw the picture (plus an ICC colour profile).
- Reads width/height from the frame header and rejects anything odd.
"""

MAX_DIM = 4096


class BadImage(ValueError):
    pass


def clean(data):
    if len(data) < 128 or data[:3] != b"\xff\xd8\xff":
        raise BadImage("not-a-jpeg")
    out = bytearray(b"\xff\xd8")
    i = 2
    width = height = None
    n = len(data)
    while i < n:
        if data[i] != 0xFF:
            raise BadImage("bad-marker")
        while i < n and data[i] == 0xFF:  # fill bytes
            i += 1
        if i >= n:
            raise BadImage("truncated")
        marker = data[i]
        i += 1
        if marker == 0xD9:
            raise BadImage("no-image-data")
        if 0xD0 <= marker <= 0xD7 or marker == 0x01:
            continue
        if i + 2 > n:
            raise BadImage("truncated")
        seglen = (data[i] << 8) | data[i + 1]
        if seglen < 2 or i + seglen > n:
            raise BadImage("bad-length")
        seg = data[i + 2:i + seglen]
        if marker == 0xDA:  # start of scan: copy the rest (compressed picture data) as is
            if width is None:
                raise BadImage("no-frame-header")
            rest = data[i - 2:]
            end = rest.rfind(b"\xff\xd9")
            if end < 0:
                raise BadImage("truncated")
            out += rest[:end + 2]
            return bytes(out), width, height
        if marker in (0xC0, 0xC1, 0xC2):
            if len(seg) < 5:
                raise BadImage("bad-frame")
            height = (seg[1] << 8) | seg[2]
            width = (seg[3] << 8) | seg[4]
            if not (1 <= width <= MAX_DIM and 1 <= height <= MAX_DIM):
                raise BadImage("bad-size")
        elif 0xC3 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):
            raise BadImage("unsupported-jpeg-type")
        keep = marker in (0xC0, 0xC1, 0xC2, 0xC4, 0xDB, 0xDD, 0xCC) \
            or (marker == 0xE0 and seg.startswith(b"JFIF\x00")) \
            or (marker == 0xE2 and seg.startswith(b"ICC_PROFILE\x00")) \
            or (marker == 0xEE and seg.startswith(b"Adobe"))
        if keep:
            out += bytes([0xFF, marker]) + data[i:i + seglen]
        i += seglen
    raise BadImage("truncated")
