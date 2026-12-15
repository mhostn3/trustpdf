"""Cookie-free site analytics.

Every row is one event. A visitor is an anonymous hash of (secret salt, IP, user agent).
The salt is random and changes every quarter; the previous salt is deleted, so a returning
visitor is recognised within a quarter but hashes cannot be linked across quarters or traced
back to an IP address. IP addresses are never stored. No cookies are set.
"""
from django.db import models
from django.utils import timezone


class Event(models.Model):
    PAGEVIEW = "pageview"   # full HTML page load (server side)
    ACTION = "action"       # POST / htmx / file download handled by a view (server side)
    CLICK = "click"         # button, tab or export click in the browser
    INPUT = "input"         # select / checkbox / radio changed in the browser (never typed text)
    ENGAGE = "engage"       # seconds the page was visible (value)
    PING = "ping"           # the page's script ran: a real browser, not a script-less bot
    ERROR = "error"         # a tool failed in the browser; name is a fixed category, never the message
    KINDS = [(k, k) for k in (PAGEVIEW, ACTION, CLICK, INPUT, ENGAGE, PING, ERROR)]
    BROWSER_KINDS = (CLICK, INPUT, ENGAGE, PING, ERROR)  # only sent by a browser that ran our script
    # Fixed failure categories (trustpdf-core.js errorCategory and ToolError's category).
    ERROR_NAMES = (
        "input",           # another problem the tool explained to the visitor
        "no-file",         # pressed the button before a file was ready
        "pages",           # bad or empty page selection
        "options",         # a required option missing (nothing marked, no signature, no text...)
        "no-text",         # no text in the PDF (a scan: PDF to Text / Word) or none recognized (OCR)
        "no-fields",       # Fill PDF Form on a PDF without form fields
        "no-password",     # Unlock: the PDF needs a password and none was typed
        "wrong-password",  # Unlock: the typed password is wrong
        "password",        # a password-protected PDF given to another tool
        "unreadable",      # not a valid PDF / damaged
        "file-changed",    # the file changed on disk after it was picked (browser NotReadableError)
        "memory",          # the browser ran out of memory
        "network",         # a library or data file did not download
        "browser",         # the browser lacks a feature the code needs (old version)
        "engine",          # the WebAssembly engine (OCR, qpdf) failed
        "other",           # unexpected, worth a look
    )
    SAVE_PREFIX = "Save "   # the "Save <tool>" button only appears after a tool produced a file

    ts = models.DateTimeField(default=timezone.now, db_index=True)
    kind = models.CharField(max_length=10, choices=KINDS)
    name = models.CharField(max_length=120, blank=True)
    path = models.CharField(max_length=300)
    tool = models.CharField(max_length=120, blank=True, db_index=True)
    visitor = models.CharField(max_length=16, db_index=True)
    session = models.CharField(max_length=16, db_index=True)
    referrer = models.CharField(max_length=200, blank=True)
    campaign = models.CharField(max_length=40, blank=True)  # ?ref= or ?utm_source= of the landing page
    country = models.CharField(max_length=2, blank=True)
    country_name = models.CharField(max_length=60, blank=True)
    city = models.CharField(max_length=80, blank=True)
    browser = models.CharField(max_length=30, blank=True)
    os = models.CharField(max_length=30, blank=True)
    device = models.CharField(max_length=10, blank=True)
    status = models.PositiveSmallIntegerField(null=True, blank=True)
    value = models.FloatField(null=True, blank=True)

    class Meta:
        indexes = [models.Index(fields=["kind", "ts"])]
        ordering = ["-ts"]

    def __str__(self):
        return f"{self.ts:%Y-%m-%d %H:%M} {self.kind} {self.name or self.path}"


class VisitorSalt(models.Model):
    """Random salt of one period (quarter); the period's first day is the key."""
    period = models.DateField(unique=True)
    salt = models.CharField(max_length=64)
