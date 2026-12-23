//go:build !ignore

package v1alpha1

import "time"

// OracleNow is the clock of this package.
var OracleNow = time.Now

// OracleActive is the unexported active.
func (w *SyncWindows) OracleActive(at time.Time) (*SyncWindows, error) { return w.active(at) }

// OracleInactive is the unexported inactiveAllows.
func (w *SyncWindows) OracleInactive(at time.Time) (*SyncWindows, error) { return w.inactiveAllows(at) }
