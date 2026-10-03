"""Disabled DOCX-to-PDF conversion."""


def convert_docx_to_pdf(docx_bytes: bytes) -> bytes:
    # PDF conversion was removed because its LibreOffice subprocess ran 5-15
    # times per request and was the primary cause of the 30-second delay.
    raise NotImplementedError("DOCX-to-PDF conversion is no longer supported.")
