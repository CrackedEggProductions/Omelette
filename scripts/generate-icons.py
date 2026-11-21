from pathlib import Path

from PIL import Image


ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "Icons" / "omelette-icon-02i-down-right-tail-schedule-bubble.png"
TARGETS = [
    ROOT / "build" / "icon.ico",
    ROOT / "build" / "tray-icon.ico",
]
SIZES = [(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)]


def main() -> None:
    with Image.open(SOURCE) as image:
        icon = image.convert("RGBA")
        for target in TARGETS:
            target.parent.mkdir(parents=True, exist_ok=True)
            icon.save(target, format="ICO", sizes=SIZES)
        icon.resize((512, 512), Image.Resampling.LANCZOS).save(ROOT / "build" / "icon.png")
        icon.resize((64, 64), Image.Resampling.LANCZOS).save(ROOT / "build" / "tray-icon.png")


if __name__ == "__main__":
    main()
