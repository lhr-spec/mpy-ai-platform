---
title: ESP32-S3 硬件引脚与外设参考手册
board: ESP32-S3
firmware: MicroPython 1.24
version_label: 1.1.0
---

# ESP32-S3 硬件引脚与外设参考手册（v1.1.0 迭代版）

本版本针对 **MicroPython 1.24** 固件更新了 DHT22 采样稳定性建议与 N16R8 模组引脚冲突约束。

## v1.1.0 关键变更说明

- DHT22 温湿度传感器在 `GPIO4` 上建议采样间隔不低于 **1000ms**，否则容易触发 `ETIMEDOUT` 超时异常。
- 继电器排风扇控制建议优先使用 `GPIO5`，并在 `safe_shutdown()` 中显式拉低电平 `value(0)`。
- **新增约束告警**：针对 ESP32-S3 N16R8 批次，将 `GPIO35`、`GPIO36`、`GPIO37` 升级为禁用引脚，避免与 Octal PSRAM 时序冲突。
- I2C 总线保持默认 `SDA=GPIO8`、`SCL=GPIO9`，推荐通信频率 `100kHz`。

```json pinmap
{
  "board": "ESP32-S3",
  "model": "ESP32-S3-DevKitC-1-N16R8",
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
    "32": "内部 SPI Flash/PSRAM 占用，严禁使用",
    "35": "v1.1.0 N16R8 批次 Octal PSRAM 冲突禁用",
    "36": "v1.1.0 N16R8 批次 Octal PSRAM 冲突禁用",
    "37": "v1.1.0 N16R8 批次 Octal PSRAM 冲突禁用"
  },
  "warning_gpios": {
    "0": "Strapping 启动配置引脚，外接强上下拉可能影响启动",
    "3": "Strapping 启动配置引脚，需注意上电电平",
    "33": "Octal PSRAM 模组(N8R8等)可能占用",
    "34": "Octal PSRAM 模组(N8R8等)可能占用",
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
