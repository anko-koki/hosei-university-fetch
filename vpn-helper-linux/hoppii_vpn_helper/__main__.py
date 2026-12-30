"""Allow `python -m hoppii_vpn_helper`."""

import sys
from .cli import main

if __name__ == "__main__":
    sys.exit(main())
