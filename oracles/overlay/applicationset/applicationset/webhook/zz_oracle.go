package webhook

// ZZDrain waits until all payloads are handled. The handler cannot be used afterwards.
func (h *WebhookHandler) ZZDrain() {
	close(h.queue)
	h.Wait()
}
