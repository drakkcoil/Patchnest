//go:build windows

package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"

	"golang.org/x/sys/windows/svc"
)

const windowsServiceName = "PatchnestAgent"

// A service and an interactive command use the same agent binary. The installer
// supplies an absolute -config path; console commands retain all existing flags.
func runPlatformService(c config) (bool, error) {
	isService, err := svc.IsWindowsService()
	if err != nil {
		return false, fmt.Errorf("detect Windows service context: %w", err)
	}
	if !isService {
		return false, nil
	}
	if err := os.Setenv("PATCHNEST_INSTALL_TYPE", "windows-service"); err != nil {
		return true, fmt.Errorf("set Windows service install type: %w", err)
	}
	handler := windowsAgentService{
		runAgent: func(ctx context.Context) error {
			if pending, err := waitForWindowsUpdate(ctx, c.path); err != nil {
				return err
			} else if pending {
				// Recovery can start the old binary before the detached updater has
				// replaced it. Exit once the marker clears so SCM starts the new one.
				return errUpdateRestart
			}
			// The detached helper cannot delete its own executable. A service
			// restart after an update is the first safe time to remove old copies.
			if err := cleanupStaleWindowsUpdateHelpers(); err != nil {
				log.Printf("clean up Windows update helpers: %v", err)
			}
			return run(ctx, c, false)
		},
		fatalExit: os.Exit,
	}
	return true, svc.Run(windowsServiceName, handler)
}

type windowsAgentService struct {
	runAgent func(context.Context) error
	fatalExit func(int)
}

func (service windowsAgentService) Execute(_ []string, requests <-chan svc.ChangeRequest, changes chan<- svc.Status) (bool, uint32) {
	changes <- svc.Status{State: svc.StartPending}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- service.runAgent(ctx) }()
	running := svc.Status{State: svc.Running, Accepts: svc.AcceptStop | svc.AcceptShutdown}
	changes <- running
	for {
		select {
		case request, open := <-requests:
			if !open {
				cancel()
				<-done
				return false, 0
			}
			switch request.Cmd {
			case svc.Interrogate:
				changes <- running
			case svc.Stop, svc.Shutdown:
				changes <- svc.Status{State: svc.StopPending, WaitHint: 30000}
				cancel()
				if err := <-done; err != nil && !errors.Is(err, context.Canceled) {
					log.Printf("agent stopped after service control: %v", err)
				}
				return false, 0
			}
		case err := <-done:
			if err != nil && !errors.Is(err, errUpdateRestart) {
				log.Printf("Windows service stopped unexpectedly: %v", err)
			}
			// Do not report SERVICE_STOPPED here. Recovery actions must work
			// immediately after installation, even before failureflag takes
			// effect at the next reboot. The updater has already launched its
			// detached helper and SCM retries after the replacement completes.
			service.fatalExit(1)
			return false, 1 // Only reached by a test exit hook.
		}
	}
}
