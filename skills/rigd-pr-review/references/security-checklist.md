# Security checklist

- Check canonical path containment, junctions, and new-file ancestors.
- Verify secret filtering before process launch and trace emission.
- Check command approval, argument boundaries, and process-tree cleanup.
- Confirm child tools cannot exceed role privileges or bypass guards.
- Verify immutable outputs, observer isolation, and complete plugin teardown.
