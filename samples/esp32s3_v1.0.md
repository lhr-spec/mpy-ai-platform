---
title: ESP32-S3 硬件引脚与外设参考手册
board: ESP32-S3
firmware: MicroPython 1.23
version_label: 1.0.0
---

# ESP32-S3-DevKitC-1 引脚规范概述

ESP32-S3 是双核 Xtensa LX7 处理器，运行 MicroPython 1.23 时需严格避开内部 SPI Flash/PSRAM 和原生 USB 占用引脚。

## 推荐外设接线与安全引脚

- DHT22 温湿度传感器：推荐使用 `GPIO4`（支持单总线开漏读取，建议外接 10kΩ 上拉电阻）。
- 继电器排风扇控制：推荐使用 `GPIO5`（上电低电平保持关断，避免误动作）。
- I2C 总线（如 BH1750 光照、BME280 气压）：默认 `SDA=GPIO8`，`SCL=GPIO9`，多个 I2C 传感器可合法共享总线。
- PWM 报警蜂鸣器：推荐使用 `GPIO6` 或 `GPIO7`，频率 100Hz–5000Hz。
- ADC1 模拟采样引脚：`GPIO1`–`GPIO10`（Wi-Fi 开启时安全可用，避免使用 ADC2）。

## 严禁与慎用引脚约束

- `GPIO22`–`GPIO25`：ESP32-S3 物理芯片不存在该引脚号，使用将触发 ValueError。
- `GPIO26`–`GPIO32`：内部 SPI Flash / Octal PSRAM 占满，严禁作为普通 GPIO 使用。
- `GPIO19`、`GPIO20`：USB D- / D+ 原生调试接口，复用会导致串口失联。
- `GPIO0`、`GPIO3`、`GPIO45`、`GPIO46`：Strapping 启动配置引脚，外接上下拉可能导致无法进入正常运行模式。
- `GPIO33`–`GPIO37`：N8R8 等 Octal PSRAM 模组占用，使用前务必核对模组型号。
- `GPIO43`、`GPIO44`：UART0 REPL 串口引脚，谨慎复用。

## 看门狗与异常保护建议

长时间运行的工业或农业采集程序必须启用 `machine.WDT(timeout=15000)` 并在主循环定期 `feed()`。
读取 DHT22 等时序敏感传感器时应包裹 `try/except`，连续超时或 CRC 校验失败 3 次后应调用安全关断函数关闭全部执行器。

```json pinmap
{
  "board": "ESP32-S3",
  "model": "ESP32-S3-DevKitC-1",
  "valid_gpios": [0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,26,27,28,29,30,31,32,33,34,35,36,37,38,39,40,41,42,43,44,45,46,47,48],
  "forbidden_gpios": {
    "19": "USB D- 原生调试接口占用",
    "20": "USB D+ 原生调试接口占用",
    "26": "内部 SPI Flash/PSRAM 占用，严禁使用",
    "27": "内部 SPI Flash/PSRAM 占用，严禁使用",
    "28": "内部 SPI Flash/PSRAM 占用，严禁使用",
    "29": "内部 SPI Flash/PSRAM 占用，严禁使用",
    "30": "内部 SPI Flash/PSRAM 占用，严禁使用",
    "31": "内部 SPI Flash/PSRAM 占用，严禁使用",
    "32": "内部 SPI Flash/PSRAM 占用，严禁使用"
  },
  "warning_gpios": {
    "0": "Strapping 启动配置引脚，外接强上下拉可能影响启动",
    "3": "Strapping 启动配置引脚，需注意上电电平",
    "33": "Octal PSRAM 模组(N8R8等)可能占用",
    "34": "Octal PSRAM 模组(N8R8等)可能占用",
    "35": "Octal PSRAM 模组(N8R8等)可能占用",
    "36": "Octal PSRAM 模组(N8R8等)可能占用",
    "37": "Octal PSRAM 模组(N8R8等)可能占用",
    "43": "UART0 TX REPL 串口占用，谨慎复用",
    "44": "UART0 RX REPL 串口占用，谨慎复用",
    "45": "Strapping VDD_SPI 电压选择引脚",
    "46": "Strapping 启动/ROM 日志引脚"
  },
  "adc_gpios": [1,2,3,4,5,6,7,8,9,10],
  "i2c_default": {"sda": 8, "scl": 9},
  "recommended_gpios": [4,5,6,7,15,16,17,18,38,39,40,41,42],
  "max_loop_ms": 60000
}
```
