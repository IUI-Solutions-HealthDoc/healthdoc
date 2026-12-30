"""The disease names come from WHO's own files, whichever way they are packed."""
import zipfile

from openpyxl import Workbook

from scripts.seed_icd_codes import rows_icd10, rows_icd11

_ICD10 = """\ufeff<icd_10_v2019><item type="chapter"><name>I</name><description>Infections</description>
<item type="block"><name>A90-A99</name><description>Viral fevers</description>
<item type="category"><name>F10</name><description>Alcohol</description>
<item type="subcategory"><name>F10.2</name><description>Use of alcohol : dependence syndrome</description></item>
</item></item></item></icd_10_v2019>"""


def test_icd10_takes_the_codes_and_not_the_chapters(tmp_path):
    wheel = tmp_path / "simple_icd_10.whl"
    with zipfile.ZipFile(wheel, "w") as archive:
        archive.writestr("simple_icd_10/data/icd_10_v2019.xml", _ICD10)
        archive.writestr("simple_icd_10/__init__.py", "raise SystemExit('never run')")
    assert [(r["code"], r["title"]) for r in rows_icd10(str(wheel))] == [
        ("F10", "Alcohol"), ("F10.2", "Use of alcohol: dependence syndrome")]


def test_icd10_still_reads_a_csv(tmp_path):
    path = tmp_path / "codes.csv"
    path.write_text("code,title\nA90 ,Dengue fever\n", encoding="utf-8")
    [row] = rows_icd10(str(path))
    assert (row["version"], row["code"], row["title"]) == ("icd10", "A90", "Dengue fever")


def test_icd11_reads_the_zipped_release_and_skips_groups(tmp_path):
    book = Workbook()
    for row in (["Foundation URI", "Linearization URI", "Code", "Title"],
                ["http://id.who.int/icd/entity/1", "http://x", None, "Dengue group"],
                ["http://id.who.int/icd/entity/2", "http://y", "1D2Z", "- - Dengue fever, unspecified"]):
        book.active.append(row)
    book.save(tmp_path / "SimpleTabulation-ICD-11-MMS-en.xlsx")
    packed = tmp_path / "release.zip"
    with zipfile.ZipFile(packed, "w") as archive:
        archive.write(tmp_path / "SimpleTabulation-ICD-11-MMS-en.xlsx", "SimpleTabulation-ICD-11-MMS-en.xlsx")
    [row] = rows_icd11(str(packed))
    assert (row["code"], row["title"], row["icd_uri"]) == ("1D2Z", "Dengue fever, unspecified", "http://id.who.int/icd/entity/2")
