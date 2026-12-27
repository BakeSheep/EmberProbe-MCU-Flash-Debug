"""Check actual committed fonts and video streams without launching a browser or recording."""
import json
import subprocess
from pathlib import Path

from fontTools.ttLib import TTFont

here = Path(__file__).resolve().parent
assets = here.parent / "assets"
media = assets / "media"


def dimensions(file):
    data = subprocess.check_output([
        "ffprobe", "-v", "error", "-show_entries", "stream=codec_name,width,height,duration", "-of", "json", file
    ])
    streams = json.loads(data)["streams"]
    assert len(streams) == 1, file
    stream = streams[0]
    return (stream["width"], stream["height"]), stream


def check_fonts():
    for name in ("noto-sans-sc", "inter", "jetbrains-mono"):
        with TTFont(assets / "fonts" / (name + ".woff2")) as font:
            required = (here / "font-characters.txt").read_text(encoding="utf8") if name == "noto-sans-sc" else map(chr, range(32, 127))
            missing = set(required) - set(map(chr, font.getBestCmap()))
            assert not missing, (name, sorted(missing))
            print(name, font["name"].getDebugName(5), "glyph coverage OK")


def check_recordings():
    timeline = json.loads((media / "timeline.json").read_text(encoding="utf8"))
    expected = set()
    for lang in ("zh", "en"):
        assert dimensions(media / f"og-{lang}.jpg")[0] == (1200, 630)
        for scene, entry in timeline.items():
            if entry.get("still") and scene != "hero":
                continue
            for narrow in (False, True):
                if narrow and "narrow" not in entry and scene != "hero":
                    continue
                width, height = entry["width"], entry["height"]
                scale = 2
                if narrow:
                    if scene == "hero":
                        scale = 1
                    else:
                        width, height = entry["narrow"]
                size = (width * scale, height * scale)
                stem = f"{scene}-{lang}" + ("-narrow" if narrow else "")
                poster, _ = dimensions(media / (stem + ".webp"))
                assert poster == size, (stem, poster, size)
                if scene == "hero":
                    continue
                movie = media / (stem + ".mp4")
                expected.add(movie)
                frame, stream = dimensions(movie)
                assert frame == size and stream["codec_name"] == "h264", (movie, stream)
                assert abs(float(stream["duration"]) - entry["duration"]) < 0.05, movie
    assert expected == set(media.glob("*.mp4"))
    sizes = [movie.stat().st_size for movie in expected]
    print(f"{len(sizes)} H.264 clips, {sum(sizes)} bytes, largest {max(sizes)} bytes")


if __name__ == "__main__":
    check_fonts()
    check_recordings()
