import os
import zipfile
import xml.etree.ElementTree as ET

src = os.path.dirname(os.path.abspath(__file__))
out = os.path.join(src, "gbt7714-footnote.xpi")
files = ["manifest.json", "bootstrap.js", "gb-t-7714-2025-note-zh.csl", "README.md"]

ET.parse(os.path.join(src, "gb-t-7714-2025-note-zh.csl"))
print("XML OK")

with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    for name in files:
        z.write(os.path.join(src, name), name)
print("wrote", out, os.path.getsize(out))
with zipfile.ZipFile(out) as z:
    print(z.namelist())
