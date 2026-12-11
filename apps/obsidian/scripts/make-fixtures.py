"""Generate small, public-text fixtures; no user vault content is read."""
from pathlib import Path
from reportlab.pdfgen import canvas
from reportlab.lib.utils import ImageReader

root = Path(__file__).resolve().parents[1]
output = root / 'tests' / 'fixtures'
output.mkdir(parents=True, exist_ok=True)
image = ImageReader(str(root.parent / 'web' / 'tests' / 'fixtures' / 'ocr.png'))
width, height = image.getSize()

def scanned_page(pdf):
    # The page contains only pixels: the fixture genuinely requires OCR.
    display_width = 500
    display_height = height * display_width / width
    pdf.drawImage(image, 48, 760 - display_height, width=display_width, height=display_height)
    pdf.showPage()

for name, mixed in [('scanned.pdf', False), ('mixed.pdf', True)]:
    pdf = canvas.Canvas(str(output / name), pagesize=(612, 792))
    pdf.setTitle('ReadAcross OCR test fixture')
    if mixed:
        pdf.setFont('Helvetica', 16)
        pdf.drawString(48, 730, 'ReadAcross selectable text page')
        pdf.setFont('Helvetica', 12)
        pdf.drawString(48, 690, 'This paragraph is extracted without OCR.')
        pdf.showPage()
    scanned_page(pdf)
    pdf.save()
