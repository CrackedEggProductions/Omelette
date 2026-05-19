from pathlib import Path

from PIL import Image


ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "Omelette.png"
TARGET = ROOT / "build" / "icon.ico"
SIZES = [(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)]


def main() -> None:
    with Image.open(SOURCE) as image:
        icon = image.convert("RGBA")
        TARGET.parent.mkdir(parents=True, exist_ok=True)
        icon.save(TARGET, format="ICO", sizes=SIZES)


if __name__ == "__main__":
    main()
