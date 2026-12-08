APP_NAME := shared-timer
ADDR     ?= :8080
BIN_PATH ?= /usr/local/bin/$(APP_NAME)
SERVICE  ?= $(APP_NAME)

.PHONY: help dev build run test update clean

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

update: ## 在服务器上拉取最新代码、重新编译并重启 systemd 服务
	git pull
	$(MAKE) build
	sudo install -m 0755 ./$(APP_NAME) $(BIN_PATH)
	sudo systemctl restart $(SERVICE)
	sudo systemctl status $(SERVICE) --no-pager -n 5

clean: ## 清理编译产物
	rm -f $(APP_NAME)
