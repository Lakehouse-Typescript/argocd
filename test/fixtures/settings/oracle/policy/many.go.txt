package main

import (
	"encoding/json"
	"sync"
)

func init() {
	// Many calls at once, for operations that mostly wait.
	handlers["many"] = func(p json.RawMessage) (any, error) {
		a := args[struct {
			Op    string
			Items []json.RawMessage
		}](p)
		res := make([]any, len(a.Items))
		var wg sync.WaitGroup
		slots := make(chan struct{}, 64)
		for i, item := range a.Items {
			wg.Add(1)
			slots <- struct{}{}
			go func() {
				defer wg.Done()
				defer func() { <-slots }()
				r, err := call(handlers[a.Op], item)
				if err != nil {
					res[i] = map[string]any{"error": err.Error()}
				} else {
					res[i] = map[string]any{"result": r}
				}
			}()
		}
		wg.Wait()
		return res, nil
	}
}
