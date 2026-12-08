APP_NAME := shared-timer
ADDR     ?= :8080

.PHONY: help dev build run test clean

help: ## 显示可用命令
	@awk 'BEGIN {FS = ":.*##"; printf "\nUsage:\n  make <target>\n\nTargets:\n"} /^[a-zA-Z0-9_-]+:.*?##/ { printf "  %-10s %s\n", $$1, $$2 }' $(MAKEFILE_LIST)

dev: ## 本地直接运行 (go run)
	go run . -addr $(ADDR)

build: ## 编译单一可执行文件
	go build -ldflags="-s -w" -o $(APP_NAME) .

run: build ## 编译并运行
	./$(APP_NAME) -addr $(ADDR)

test: ## 运行 Go 与前端核心测试
	go test -race -v ./...
	node --test tests/timer-core.test.mjs

clean: ## 清理编译产物
	rm -f $(APP_NAME)
