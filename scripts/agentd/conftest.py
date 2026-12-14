"""Test isolation for the session manager's tests (pytest loads this before any test module)."""
import os

# A test manager must never file incidents on the real /errors board (7 Dec 2026: a test run opened SG-1-PSS7M-0349..0351 for host "testhost").
os.environ["DEVFLOW_INCIDENTS_FROM_LOGS"] = "0"
