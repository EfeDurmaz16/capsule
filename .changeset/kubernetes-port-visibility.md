---
"@capsule-sdk/kubernetes": patch
---

Reject mixed public and private service ports before creating Kubernetes resources. Kubernetes applies the Service type to every port in a Service. Deploy separate Services when ports need different visibility.
