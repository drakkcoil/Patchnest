package main

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"strings"
	"time"
)

var errInvalidRemoteDiscovery = errors.New("invalid web-managed discovery scope")

// The server controls private/local scan ranges for an enrolled agent. Public
// ranges remain a local-only opt-in even when allow_public_cidrs is installed.
func applyRemoteDiscovery(local config, remote remoteConfig) (config, error) {
	if remote.Discovery == nil {
		local.appliedConfigRevision = remote.Revision
		return local, nil
	}
	override := remote.Discovery
	if len(override.Networks) == 0 {
		return local, fmt.Errorf("%w: networks must not be empty", errInvalidRemoteDiscovery)
	}
	effective := local
	effective.Networks = append([]string(nil), override.Networks...)
	effective.AllowPublicCIDRs = false
	if override.Ports != nil {
		if len(*override.Ports) == 0 {
			return local, fmt.Errorf("%w: ports must not be empty", errInvalidRemoteDiscovery)
		}
		effective.Ports = append([]int(nil), (*override.Ports)...)
	}
	if override.ScanInterval != nil {
		if *override.ScanInterval == "" {
			return local, fmt.Errorf("%w: scanInterval must not be empty", errInvalidRemoteDiscovery)
		}
		effective.ScanInterval = *override.ScanInterval
	}
	if override.MaxHosts != nil {
		if *override.MaxHosts == 0 {
			return local, fmt.Errorf("%w: maxHosts must not be zero", errInvalidRemoteDiscovery)
		}
		effective.MaxHosts = *override.MaxHosts
	}
	if err := effective.validate(); err != nil {
		return local, fmt.Errorf("%w: %v", errInvalidRemoteDiscovery, err)
	}
	if override.ScanInterval != nil && effective.interval > 168*time.Hour {
		return local, fmt.Errorf("%w: scanInterval must be at most 168h", errInvalidRemoteDiscovery)
	}
	effective.appliedConfigRevision = remote.Revision
	return effective, nil
}

func fetchEffectiveConfig(ctx context.Context, local config, api *apiClient, saved registration) (remoteConfig, config, error) {
	return fetchEffectiveConfigWithPoll(ctx, local, api, saved, false)
}

func fetchEffectiveConfigWithPoll(ctx context.Context, local config, api *apiClient, saved registration, quietPoll bool) (remoteConfig, config, error) {
	remote, err := api.fetchConfigWithPoll(ctx, saved, quietPoll)
	if err != nil { return remoteConfig{}, local, err }
	effective, err := applyRemoteDiscovery(local, remote)
	if err != nil { return remoteConfig{}, local, err }
	return remote, effective, nil
}

func scanScopeFingerprint(c config) string {
	// A changed list starts at the beginning so a newly added VLAN subnet does
	// not inherit an unrelated cursor from the previous scope.
	sum := sha256.Sum256([]byte(strings.Join(c.Networks, "\x00")))
	return fmt.Sprintf("%x", sum[:8])
}
